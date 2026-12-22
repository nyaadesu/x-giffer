(() => {
  const MARK = "xgdAttached";
  // Each video's button bar and back, so a bar can be rebuilt when X reuses
  // the <video> for another post or drops the bar while re-rendering.
  const bars = new WeakMap();
  const owners = new WeakMap();
  const SRC_RE = /video\.twimg\.com\/tweet_video\/([\w-]+)\.mp4/;
  const POSTER_RE = /pbs\.twimg\.com\/tweet_video_thumb\/([\w-]+)\./;
  const VIDEO_POSTER_RE = /pbs\.twimg\.com\/(?:amplify_video_thumb|ext_tw_video_thumb)\/(\d+)\//;

  // A video with a custom thumbnail has an ordinary uploaded image as poster.
  const IMAGE_POSTER_RE = /pbs\.twimg\.com\/media\/([\w-]+)/;
  const VIDEO_ID_RE = /video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/(\d+)\//;

  // X only uses /tweet_video/ for GIFs; real videos stream via blob: URLs
  // with amplify_video / ext_tw_video posters, so they never match here.
  function gifMediaId(video) {
    const srcs = [video.currentSrc, video.src, ...[...video.querySelectorAll("source")].map((s) => s.src)];
    for (const s of srcs) {
      const m = s && s.match(SRC_RE);
      if (m) return m[1];
    }
    const m = video.poster && video.poster.match(POSTER_RE);
    return m ? m[1] : null;
  }

  // Real videos have no usable URL in the DOM; the media ID in the poster is
  // used to find their MP4s in the player's React props (see videoInfo).
  function videoMediaId(video) {
    const m = video.poster?.match(VIDEO_POSTER_RE);
    if (m) return m[1];
    // A custom thumbnail doesn't name the video, but the player's data has both.
    const image = video.poster?.match(IMAGE_POSTER_RE)?.[1];
    if (!image) return null;
    try {
      const media = findPlayerData(
        video,
        (obj) => obj.video_info && String(obj.media_url_https).match(IMAGE_POSTER_RE)?.[1] === image,
      );
      if (!media) return null;
      return variantUrls(media.video_info).map((url) => url.match(VIDEO_ID_RE)?.[1]).find(Boolean) || null;
    } catch (err) {
      // Don't let one odd player keep the other videos from getting buttons.
      console.error("[X Giffer]", err);
      return null;
    }
  }

  // Copy the array first: the page's own map() can't call our function.
  function variantUrls(info) {
    return Array.isArray(info.variants) ? Array.from(info.variants).map((v) => String(v?.url)) : [];
  }

  // Look for an object that matches() in a props object.
  function findInProps(props, matches) {
    const seen = new Set();
    let level = [props];
    for (let depth = 0; depth < 6 && level.length; depth++) {
      const next = [];
      for (const obj of level) {
        if (seen.has(obj)) continue;
        seen.add(obj);
        try {
          if (matches(obj)) return obj;
          for (const key of Object.keys(obj)) {
            // Rendered children and React's own links lead all over the page.
            if (key === "children" || key.startsWith("_owner")) continue;
            const value = obj[key];
            if (value && typeof value === "object" && !value.nodeType) next.push(value);
          }
        } catch {
          // Something we may not read, such as another site's frame.
        }
      }
      level = next;
    }
    return null;
  }

  /**
   * Search the data X's own player was rendered with. That lives on page
   * objects content scripts normally can't see, hence wrappedJSObject; only
   * copy plain strings and numbers out of what this returns.
   */
  function findPlayerData(video, matches) {
    for (let el = video; el && el.tagName !== "ARTICLE"; el = el.parentElement) {
      const page = el.wrappedJSObject;
      const key = Object.keys(page).find((k) => k.startsWith("__reactFiber$"));
      if (!key) continue;
      let fiber = page[key];
      for (let i = 0; fiber && i < 40; i++, fiber = fiber.return) {
        // React keeps two copies of each fiber and swaps them on every update,
        // so when X reuses a player, either one may have the current video.
        for (const props of [fiber.memoizedProps, fiber.alternate?.memoizedProps]) {
          const found = props && typeof props === "object" && findInProps(props, matches);
          if (found) return found;
        }
      }
      break;
    }
    return null;
  }

  // A video's MP4 variants and length.
  function videoInfo(video, mediaId) {
    const info = findPlayerData(video, (obj) => variantUrls(obj).some((url) => url.includes(`/${mediaId}/`)));
    if (!info) return null;
    return {
      variants: Array.from(info.variants)
        .filter((v) => v.content_type === "video/mp4")
        .map((v) => ({ url: String(v.url), bitrate: Number(v.bitrate) || 0 })),
      seconds: (Number(info.duration_millis) || 0) / 1000,
    };
  }

  function tweetInfo(video) {
    const parse = (path) => {
      const m = path.match(/^\/([^/]+)\/status\/(\d+)/);
      return m ? { user: m[1], id: m[2] } : null;
    };
    const page = parse(location.pathname);
    const links = [...(video.closest("article")?.querySelectorAll('a[href*="/status/"]') || [])]
      .map((a) => ({ time: !!a.querySelector("time"), path: a.getAttribute("href") }))
      .filter((l) => /^\/[^/]+\/status\/\d+$/.test(l.path));
    // On a post's own page that post wins, even if it quotes another. Elsewhere
    // it's the timestamp in the post's header, which X only sometimes puts in a
    // <time>; without one it's still the first plain link to a post.
    const link = links.find((l) => page && parse(l.path).id === page.id) || links.find((l) => l.time) || links[0];
    return link ? parse(link.path) : page;
  }

  function basenameFor(video, mediaId) {
    const info = tweetInfo(video);
    const name = info ? `${info.user}_${info.id}` : `x-gif_${mediaId}`;
    return name.replace(/[^\w.-]/g, "_");
  }

  function swallow(e) {
    // Keep X from opening the media viewer / toggling playback.
    e.stopPropagation();
    if (e.type === "click") e.preventDefault();
  }

  function run(button, video, media, format) {
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = "…";
    // Drop the last failure's reason; it stays on the ✗ until the next try.
    button.title = button.dataset.title;

    const reset = (text) => {
      button.textContent = text;
      setTimeout(() => {
        button.textContent = label;
        button.disabled = false;
      }, text === label ? 0 : 2500);
    };

    let source;
    if (media.gif) {
      source = { url: `https://video.twimg.com/tweet_video/${media.gif}.mp4` };
    } else {
      try {
        source = videoInfo(video, media.video);
      } catch (err) {
        console.error("[X Giffer]", err);
      }
      if (!source) {
        button.title = "couldn't find this video's MP4 in the page; try reloading it";
        reset("✗");
        return;
      }
    }

    const port = browser.runtime.connect({ name: "xgd-download" });
    port.onMessage.addListener((msg) => {
      if (msg.type === "progress") {
        button.textContent = msg.stage === "fetch" ? "…" : `${Math.round(msg.value * 100)}%`;
      } else if (msg.type === "done") {
        reset("✓");
        port.disconnect();
      } else if (msg.type === "error") {
        button.title = msg.message;
        reset("✗");
        port.disconnect();
      }
    });
    port.onDisconnect.addListener(() => {
      if (button.disabled && button.textContent !== "✓" && button.textContent !== "✗") reset("✗");
    });
    port.postMessage({ ...source, basename: basenameFor(video, media.gif || media.video), format });
  }

  function makeButton(text, title, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "xgd-btn";
    b.textContent = text;
    b.title = title;
    b.dataset.title = title;
    for (const ev of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend"]) {
      b.addEventListener(ev, swallow);
    }
    b.addEventListener("click", (e) => {
      swallow(e);
      onClick(b);
    });
    return b;
  }

  function attach(video) {
    const gif = gifMediaId(video);
    const media = gif ? { gif } : { video: videoMediaId(video) };
    const key = media.gif || media.video;
    const old = bars.get(video);
    if (!key) {
      // Reused for something we can't download, such as a live replay: the
      // buttons left over would save the previous post.
      if (video.poster) old?.remove();
      return;
    }
    if (old?.isConnected && video.dataset[MARK] === key) return;
    old?.remove();
    video.dataset[MARK] = key;
    const kind = media.gif ? "GIF" : "video";

    const host = video.closest('[data-testid="videoPlayer"]') || video.parentElement;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";

    const bar = document.createElement("div");
    bar.className = "xgd-bar";
    bar.append(
      makeButton("GIF", `Download ${kind} as GIF`, (b) => run(b, video, media, "gif")),
      makeButton("MP4", `Download ${kind} as MP4`, (b) => run(b, video, media, "mp4")),
    );
    host.append(bar);
    bars.set(video, bar);
    owners.set(bar, video);
  }

  function scan(root) {
    if (root.nodeType !== 1) return;
    if (root.tagName === "VIDEO") attach(root);
    else root.querySelectorAll?.("video").forEach(attach);
  }

  scan(document.body);
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "attributes") {
        // A <video> may get its src/poster after it was inserted.
        if (m.target.tagName === "VIDEO") attach(m.target);
      } else {
        m.addedNodes.forEach(scan);
        // X re-rendering the player can throw our bar away; put it back.
        m.removedNodes.forEach((node) => {
          const video = owners.get(node);
          if (video?.isConnected) attach(video);
        });
      }
    }
  }).observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "poster"],
  });
})();
