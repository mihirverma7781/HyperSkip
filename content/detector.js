/**
 * Streaming Ad Skipper - Safe & Ultra-Fast Content Engine
 * Detects in-video ads, accelerates playback (16x), auto-mutes,
 * auto-clicks skip buttons, and removes in-webapp promo banners.
 */

(function () {
  'use strict';

  if (window.__stream_skipper_v3) return;
  window.__stream_skipper_v3 = true;

  console.log('[Stream Skipper] Active and monitoring.');

  // Default configuration
  let settings = {
    enabled: true,
    playbackSpeed: 16,
    instantSeek: true,
    autoMute: true,
    autoSkipButtons: true,
    blurAdVideo: true,
    skipIntros: true,
    removeWebappAds: true,
    presenterMode: false
  };

  // State
  let isAdActive = false;
  let previousMuted = false;
  let previousPlaybackRate = 1.0;
  let adStartTime = 0;
  let nonAdCount = 0;
  let adStatsRecorded = false;

  // Platform detection
  const isAmazon = /amazon\.|primevideo\./i.test(window.location.hostname);
  const isHotstar = /hotstar\.|jiocinema\.|jiostar\./i.test(window.location.hostname);
  const isYouTube = /(^|\.)youtube\.com$/i.test(window.location.hostname);

  // Reloading an unpacked extension invalidates content scripts that are
  // already running in open tabs. Do not let a missing runtime bridge stop
  // the ad handler; a page refresh installs the current content script.
  function sendToBackground(message) {
    const runtime = typeof chrome !== 'undefined' ? chrome.runtime : undefined;
    if (!runtime || typeof runtime.sendMessage !== 'function') return;

    try {
      const pending = runtime.sendMessage(message);
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {});
      }
    } catch (e) {}
  }

  // Load settings
  chrome.storage.local.get(null, (stored) => {
    if (stored) {
      settings = { ...settings, ...stored };
    }
  });

  // Listen for settings changes
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') {
      for (const [key, change] of Object.entries(changes)) {
        settings[key] = change.newValue;
      }
      if (!settings.enabled && isAdActive) {
        restorePlayback();
      }
      if (!settings.enabled || changes.removeWebappAds) {
        restoreWebappAds();
      }
    }
  });

  // Precise in-video ad detection regexes
  const GO_ADS_FREE_REGEX = /go\s+ads?\s*free/i;
  const HOTSTAR_AD_TIMER_REGEX = /^Ad\s*[·•:\-\s]\s*\d{1,2}:\d{2}/i;
  const PRIME_AD_TIMER_REGEX = /\bAd\s+\d{1,2}:\d{2}\b/i;
  const PRIME_LEARN_MORE_REGEX = /\bAd\b[\s\S]{0,40}\bLearn\s+more\b/i;
  const AD_COUNT_REGEX = /\bAd\s+\d+\s+of\s+\d+/i;

  // Locate the active player container
  function getPlayerContainer() {
    if (document.fullscreenElement) {
      return document.fullscreenElement;
    }

    if (isAmazon) {
      // Find the overarching Prime Video player wrapper that houses both the video and overlay layers
      const amazonPlayer = document.getElementById('dv-web-player')
        || document.querySelector('.webPlayerSDKContainer')
        || document.querySelector('.dv-player-container')
        || document.querySelector('.f1sf305u')?.parentElement?.parentElement
        || document.querySelector('video')?.parentElement?.parentElement?.parentElement
        || document.body;
      return amazonPlayer;
    }

    if (isHotstar) {
      const hotstarPlayer = document.querySelector(
        '[data-testid*="player"], .watch-container, [class*="player-container"]'
      ) || document.querySelector('video')?.parentElement?.parentElement || document.body;
      return hotstarPlayer;
    }

    if (isYouTube) {
      return document.querySelector('#movie_player.html5-video-player')
        || document.querySelector('.html5-video-player')
        || document.querySelector('.html5-video-container')
        || document.body;
    }

    return document.body;
  }

  // Scan for in-video ad markers strictly within the video player
  function checkIsAdPlaying() {
    const videos = document.querySelectorAll('video');
    if (videos.length === 0) return false;

    // 1. Amazon Prime Video checks
    if (isAmazon) {
      // Check A: Sibling layer of the transparent interaction overlay (.f1sf305u)
      const interactionLayer = document.querySelector('.f1sf305u');
      if (interactionLayer && interactionLayer.parentElement) {
        const siblings = interactionLayer.parentElement.children;
        for (let i = 0; i < siblings.length; i++) {
          const sib = siblings[i];
          if (sib !== interactionLayer) {
            const sibText = (sib.textContent || '').trim();
            if (sibText && (/Learn\s*more/i.test(sibText) || (/\bAd\b/i.test(sibText) && /\d{1,2}:\d{2}/.test(sibText)))) {
              return true;
            }
          }
        }
      }

      const player = getPlayerContainer();

      // Check B: Dedicated Prime Video ad timer / label elements
      const sdkAdTimer = player.querySelector('.atvwebplayersdk-ad-timer, .atvwebplayersdk-ad-label');
      if (sdkAdTimer && sdkAdTimer.offsetParent !== null) {
        const timerText = (sdkAdTimer.textContent || '').trim();
        if (/\d{1,2}:\d{2}|\bAd\b/i.test(timerText)) {
          return true;
        }
      }

      // Check C: Text signatures inside the player container ("Learn more", "Ad 1:08", "Ad 1 of 2")
      const candidates = player.querySelectorAll('button, a, [role="button"], span, div, p');
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        if (el.children.length <= 5) {
          const text = (el.textContent || '').trim();
          if (!text || text.length > 80) continue;

          // "Learn more" is only displayed during ad breaks in Prime Video player
          if (/^Learn\s*more$/i.test(text) || /\bAd\b[\s\S]{0,40}\bLearn\s*more\b/i.test(text)) {
            return true;
          }

          // "Ad 1:08", "Ad 0:45", "Ad · 0:15", "Ad: 0:30"
          if (/\bAd\b\s*[:·•\-\s]?\s*\d{1,2}:\d{2}\b/i.test(text)) {
            return true;
          }

          // "Ad 1 of 2", "Ad 2 of 2"
          if (/\bAd\s+\d+\s+of\s+\d+/i.test(text)) {
            return true;
          }
        }
      }
      return false;
    }

    // 2. JioHotstar checks
    if (isHotstar) {
      const player = getPlayerContainer();

      // Hotstar explicit ad badge / indicator
      const adTag = player.querySelector('[data-testid*="ad-badge"], [data-testid*="ad-indicator"], .ad-tag, .adBadge');
      if (adTag && (adTag.offsetParent !== null || adTag.offsetWidth > 0)) {
        return true;
      }

      const candidates = player.querySelectorAll('button, [role="button"], span, div');
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        if (el.children.length <= 3) {
          const text = (el.textContent || '').trim();
          if (!text || text.length > 70) continue;

          // Hotstar patterns: "Go Ads free", "Ad · 00:15", "Ad 1 of 2"
          if (GO_ADS_FREE_REGEX.test(text) || HOTSTAR_AD_TIMER_REGEX.test(text) || AD_COUNT_REGEX.test(text)) {
            return true;
          }
        }
      }
      return false;
    }

    // 3. YouTube checks. These player classes are set only during an ad break;
    // do not infer an ad from page text, which could match a video title/comment.
    if (isYouTube) {
      const player = getPlayerContainer();
      const visibleAdOverlay = Array.from(player.querySelectorAll(
        '.ytp-ad-text, .ytp-ad-player-overlay, .ytp-ad-preview-container, .ytp-ad-skip-button, .ytp-ad-skip-button-modern'
      )).some((element) => element.getClientRects().length > 0);
      return player.classList.contains('ad-showing')
        || player.classList.contains('ad-interrupting')
        || visibleAdOverlay;
    }

    return false;
  }

  // Auto-click Skip buttons safely without touching playback controls
  function handleSkipButtons() {
    if (!settings.autoSkipButtons) return false;

    const player = getPlayerContainer();

    // YouTube injects these controls beside the video in the player overlay.
    // Prefer its dedicated selectors so we never mistake a normal playback
    // control or a page-level button for an ad skip action.
    if (isYouTube) {
      const youtubeSkipButtons = document.querySelectorAll(
        '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button-container, .ytp-ad-skip-button-slot button, button[class*="ytp-ad-skip-button"], [aria-label^="Skip ad" i]'
      );
      const youtubeSkipButton = Array.from(youtubeSkipButtons).find((element) =>
        element.getClientRects().length > 0 && !element.disabled
      );
      if (youtubeSkipButton) {
        console.log('[Stream Skipper] Auto-clicking YouTube ad skip button.');
        try {
          const actionable = youtubeSkipButton.closest('button, [role="button"]') || youtubeSkipButton;
          const mouseEventOptions = { bubbles: true, cancelable: true, view: window };
          if (typeof PointerEvent === 'function') {
            actionable.dispatchEvent(new PointerEvent('pointerdown', mouseEventOptions));
            actionable.dispatchEvent(new PointerEvent('pointerup', mouseEventOptions));
          }
          actionable.dispatchEvent(new MouseEvent('mousedown', mouseEventOptions));
          actionable.dispatchEvent(new MouseEvent('mouseup', mouseEventOptions));
          actionable.click();
          return true;
        } catch (e) {}
        return false;
      }
    }

    const clickables = player.querySelectorAll('button, [role="button"], div[class*="skip" i], a[role="button"]');

    for (let i = 0; i < clickables.length; i++) {
      const el = clickables[i];
      if (el.offsetParent === null && el.offsetWidth === 0) continue;

      const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
      if (!text) continue;

      // CRITICAL SAFETY CHECK: NEVER click forward 10s, backward, jump, or next episode!
      if (/\b(10|15|30|forward|backward|jump|next|episode)\b/i.test(text)) {
        continue;
      }

      // NEVER click "Go Ads free"!
      if (GO_ADS_FREE_REGEX.test(text)) continue;

      // Strictly match Ad skip buttons
      if (/^Skip\s*Ad[s]?$/i.test(text) || /^Skip$/i.test(text)) {
        console.log('[Stream Skipper] Auto-clicking ad skip button:', text);
        try {
          el.click();
          el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        } catch (e) {}
        return true;
      }

      // Strictly match Intro/Recap skip buttons if enabled
      if (settings.skipIntros && /^(Skip\s*(Intro|Recap|Credits))$/i.test(text)) {
        console.log('[Stream Skipper] Auto-clicking intro skip button:', text);
        try {
          el.click();
          el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        } catch (e) {}
        return false;
      }
    }

    return false;
  }

  // ==========================================
  // In-WebApp Ad Removal — CDN-safe only
  // Only hides elements we can identify 100% by their network origin.
  // No data-testid, no class names, no parent collapsing.
  // ==========================================

  function cleanWebappAds() {
    if (!settings.enabled || !settings.removeWebappAds) return;

    // Hide injected third-party ad iframes
    const adIframes = document.querySelectorAll(
      'iframe[src*="doubleclick.net"], iframe[src*="jioads.in"], iframe[src*="googlesyndication.com"], iframe[id="google_ads_iframe"]'
    );
    adIframes.forEach((el) => {
      el.setAttribute('data-stream-skipper-hidden', 'true');
      el.style.setProperty('display', 'none', 'important');
      el.style.setProperty('visibility', 'hidden', 'important');
      el.style.setProperty('height', '0', 'important');
      el.style.setProperty('width', '0', 'important');
    });

    // On Hotstar only: hide images/video served from the Hotstar ad CDN
    if (isHotstar) {
      const adMedia = document.querySelectorAll(
        'img[src*="hesads.akamaized.net"], video[src*="hesads.akamaized.net"]'
      );
      adMedia.forEach((el) => {
        el.setAttribute('data-stream-skipper-hidden', 'true');
        el.style.setProperty('display', 'none', 'important');
        el.style.setProperty('visibility', 'hidden', 'important');
        el.style.setProperty('opacity', '0', 'important');
      });
    }
  }

  // Undo only inline styles created by HyperSkip. Content that was already
  // blocked at the network layer requires a page refresh to be requested again.
  function restoreWebappAds() {
    document.querySelectorAll('[data-stream-skipper-hidden="true"]').forEach((el) => {
      el.style.removeProperty('display');
      el.style.removeProperty('visibility');
      el.style.removeProperty('height');
      el.style.removeProperty('width');
      el.style.removeProperty('opacity');
      el.removeAttribute('data-stream-skipper-hidden');
    });
  }

  // HUD management
  function showHUD(speed) {
    if (settings.presenterMode) {
      hideHUD();
      return;
    }

    const container = document.fullscreenElement || document.body || document.documentElement;
    let hud = document.getElementById('jioad-hud');
    if (!hud) {
      hud = document.createElement('div');
      hud.id = 'jioad-hud';
      hud.innerHTML = `
        <span class="jioad-hud-icon">⚡</span>
        <span class="jioad-hud-text">Skipping Ad</span>
        <span class="jioad-hud-badge" id="jioad-hud-speed">${speed}x</span>
      `;
      container.appendChild(hud);
    } else {
      if (hud.parentElement !== container) {
        container.appendChild(hud);
      }
      const badge = document.getElementById('jioad-hud-speed');
      if (badge) badge.textContent = `${speed}x`;
      hud.style.display = 'flex';
    }
  }

  function hideHUD() {
    const hud = document.getElementById('jioad-hud');
    if (hud) hud.style.display = 'none';
  }

  // Apply acceleration & mute
  function accelerateAd() {
    const videos = document.querySelectorAll('video');
    if (videos.length === 0) return;

    const targetSpeed = Number(settings.playbackSpeed) || 16.0;

    if (!isAdActive) {
      isAdActive = true;
      adStartTime = Date.now();
      nonAdCount = 0;
      adStatsRecorded = false;

      previousMuted = videos[0].muted;
      previousPlaybackRate = videos[0].playbackRate <= 2 ? (videos[0].playbackRate || 1.0) : 1.0;

      console.log(`[Stream Skipper] Ad detected! Accelerating to ${targetSpeed}x & muting.`);
    }

    videos.forEach((video) => {
      try {
        if (settings.autoMute && !video.muted) {
          video.muted = true;
        }

        if (video.playbackRate !== targetSpeed) {
          video.playbackRate = targetSpeed;
        }

        // Only instant-seek on Hotstar's standalone ad clips. Prime Video and
        // YouTube can stitch ad and content segments into one media timeline.
        if (settings.instantSeek && isHotstar) {
          if (video.duration && isFinite(video.duration) && video.duration > 0 && video.duration <= 90) {
            if (video.currentTime < video.duration - 0.1) {
              video.currentTime = video.duration;
            }
          }
        }

        // Apply blur only if enabled and not in presenter/meeting mode
        if (settings.blurAdVideo && !settings.presenterMode) {
          video.classList.add('jioad-video-blur');
        }
      } catch (e) {}
    });

    showHUD(targetSpeed);
  }

  // Restore normal playback
  function restorePlayback() {
    if (!isAdActive) return;
    isAdActive = false;
    nonAdCount = 0;

    console.log('[Stream Skipper] Ad ended. Restoring original speed and volume.');

    const videos = document.querySelectorAll('video');
    videos.forEach((video) => {
      try {
        video.playbackRate = previousPlaybackRate || 1.0;
        if (settings.autoMute) {
          video.muted = previousMuted;
        }
        video.classList.remove('jioad-video-blur');
      } catch (e) {}
    });

    hideHUD();

    // Estimate saved time from the observed accelerated duration. A native
    // skip is also counted as at least one saved second without inventing an
    // ad-length value that YouTube does not expose to content scripts.
    const elapsedSeconds = Math.max(1, (Date.now() - adStartTime) / 1000);
    const speed = Number(settings.playbackSpeed) || 16;
    const savedSeconds = Math.max(1, Math.round(elapsedSeconds * Math.max(0, speed - 1)));
    sendToBackground({ action: 'TIME_SAVED', duration: savedSeconds });
    adStatsRecorded = false;
  }

  // Count an ad as soon as it is detected, so the popup reflects activity
  // during a long unskippable ad instead of waiting for it to finish.
  function recordDetectedAd() {
    if (adStatsRecorded) return;
    adStatsRecorded = true;
    sendToBackground({ action: 'AD_SKIPPED' });
  }

  // Attach event listeners to clamp playback rate and muting if player script attempts to reset them during ad
  function attachVideoListeners(video) {
    if (video.__skipper_attached) return;
    video.__skipper_attached = true;

    video.addEventListener('ratechange', () => {
      if (isAdActive && settings.enabled) {
        const targetSpeed = Number(settings.playbackSpeed) || 16.0;
        if (video.playbackRate !== targetSpeed) {
          video.playbackRate = targetSpeed;
        }
      }
    });

    video.addEventListener('volumechange', () => {
      if (isAdActive && settings.enabled && settings.autoMute && !video.muted) {
        video.muted = true;
      }
    });
  }

  // Periodic video ad monitor loop (every 250ms)
  setInterval(() => {
    if (!settings.enabled) return;

    document.querySelectorAll('video').forEach(attachVideoListeners);

    const adDetected = checkIsAdPlaying();

    if (adDetected) {
      nonAdCount = 0;
      // YouTube ads can be stitched into the same MSE timeline as content,
      // so accelerate and mute them but never seek within that timeline.
      accelerateAd();
      recordDetectedAd();

      handleSkipButtons();
    } else if (isAdActive) {
      nonAdCount++;
      if (nonAdCount >= 2) {
        restorePlayback();
      }
    } else {
      // Keep intro/recap automation available when an ad is not active.
      handleSkipButtons();
    }
  }, 250);

  // Periodic webapp banner cleaner (every 800ms)
  setInterval(cleanWebappAds, 800);
  cleanWebappAds();

  // YouTube adds its Skip button dynamically. Observe insertions as well as
  // polling so that the control is activated as soon as it becomes clickable.
  if (isYouTube && document.documentElement) {
    let youtubeSkipScanPending = false;
    const youtubeSkipObserver = new MutationObserver(() => {
      if (!settings.enabled || youtubeSkipScanPending) return;
      youtubeSkipScanPending = true;
      setTimeout(() => {
        youtubeSkipScanPending = false;
        handleSkipButtons();
      }, 0);
    });
    youtubeSkipObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

})();
