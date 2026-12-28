/* Shrinks a review to 480p before upload, like the VMcraft app. If the browser cannot do that, the original file is kept. */
(function () {
  var SHORT = 480;

  function pickType() {
    if (!window.MediaRecorder) return "";
    var types = ["video/mp4", "video/webm;codecs=vp8,opus", "video/webm"];
    for (var i = 0; i < types.length; i++) {
      if (!MediaRecorder.isTypeSupported || MediaRecorder.isTypeSupported(types[i])) return types[i];
    }
    return "";
  }

  function extOf(type) {
    return type.indexOf("mp4") >= 0 ? "mp4" : "webm";
  }

  window.vmcCompress = function (file, start, end, onProgress) {
    return new Promise(function (resolve) {
      var type = pickType();
      if (!type || !file) { resolve(file); return; }
      var video = document.createElement("video");
      video.muted = false;
      video.volume = 0;
      video.playsInline = true;
      video.preload = "auto";
      var url = URL.createObjectURL(file);
      var done = false;
      function finish(out) {
        if (done) return;
        done = true;
        try { video.pause(); } catch (e) {}
        URL.revokeObjectURL(url);
        resolve(out || file);
      }
      video.onerror = function () { finish(file); };
      video.onloadedmetadata = function () {
        var w = video.videoWidth || 0;
        var h = video.videoHeight || 0;
        var shortSide = Math.min(w, h);
        var duration = video.duration;
        if (!w || !h || !isFinite(duration) || duration <= 0) { finish(file); return; }
        var from = Math.max(0, start || 0);
        var to = Math.min(duration, end || duration);
        if (to - from < 1) { finish(file); return; }
        if (shortSide <= SHORT && file.size <= 12 * 1024 * 1024 && from === 0 && to >= duration - 0.4) {
          finish(file);
          return;
        }
        var scale = shortSide > SHORT ? SHORT / shortSide : 1;
        var cw = Math.max(2, Math.round(w * scale / 2) * 2);
        var ch = Math.max(2, Math.round(h * scale / 2) * 2);
        var canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;
        var ctx = canvas.getContext("2d");
        if (!ctx || !canvas.captureStream) { finish(file); return; }
        var stream = canvas.captureStream(30);
        try {
          var audioCtx = new (window.AudioContext || window.webkitAudioContext)();
          var source = audioCtx.createMediaElementSource(video);
          var dest = audioCtx.createMediaStreamDestination();
          source.connect(dest);
          source.connect(audioCtx.destination);
          dest.stream.getAudioTracks().forEach(function (track) { stream.addTrack(track); });
        } catch (e) {}
        var chunks = [];
        var rec;
        try {
          rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 1200000, audioBitsPerSecond: 64000 });
        } catch (e) {
          finish(file);
          return;
        }
        rec.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
        rec.onerror = function () { finish(file); };
        rec.onstop = function () {
          if (!chunks.length) { finish(file); return; }
          var blob = new Blob(chunks, { type: type.split(";")[0] });
          if (blob.size < 1000 || blob.size >= file.size && shortSide <= SHORT) { finish(file); return; }
          var name = (file.name || "review").replace(/\.[^.]+$/, "") + "." + extOf(type);
          finish(new File([blob], name, { type: blob.type }));
        };
        video.ontimeupdate = function () {
          if (onProgress) onProgress(Math.min(99, Math.round((video.currentTime - from) / (to - from) * 100)));
          if (video.currentTime >= to - 0.05) {
            video.pause();
            if (rec.state !== "inactive") rec.stop();
          }
        };
        video.onended = function () {
          if (rec.state !== "inactive") rec.stop();
        };
        video.currentTime = from;
        video.onseeked = function () {
          video.onseeked = null;
          try { rec.start(250); } catch (e) { finish(file); return; }
          video.play().catch(function () { finish(file); });
          function draw() {
            if (done || video.paused && video.currentTime >= to - 0.05) return;
            ctx.drawImage(video, 0, 0, cw, ch);
            if (!video.paused && !video.ended) requestAnimationFrame(draw);
          }
          draw();
        };
      };
      video.src = url;
    });
  };
})();
