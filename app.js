/**
 * app.js
 * ส่วนควบคุม UI, กล้องเรียลไทม์, Auto-Hold เมื่อสัญญาณนิ่ง, สอบเทียบหลายซ้ำ, ประวัติ และตัวจับเวลา
 */
(function () {
  "use strict";

  const Engine = window.ArsenicColorEngine;
  const STORAGE_KEY = "arsenic_phone_pro_v2";
  const CAL_LEVELS = [0, 5, 10, 25, 50];

  // ค่าสอบเทียบเริ่มต้น (ค่าตัวอย่างสมมติ ต้องสอบเทียบกับชุดตรวจจริงก่อนนำไปใช้อ้างอิง)
  const STARTER_CAL = [
    { ppb: 0,  L: 94.0, a: -0.5, b:  2.0, reps: [] },
    { ppb: 5,  L: 91.0, a:  0.5, b: 14.0, reps: [] },
    { ppb: 10, L: 87.5, a:  2.5, b: 26.0, reps: [] },
    { ppb: 25, L: 79.0, a:  8.5, b: 46.0, reps: [] },
    { ppb: 50, L: 68.0, a: 17.0, b: 58.0, reps: [] }
  ];

  const state = {
    theme: "auto",
    isCalibratedReal: false,
    calPoints: STARTER_CAL.map((p) => ({ ...p, reps: [] })),
    calModel: null,
    history: [],

    // สถานะกล้องและลูปเรียลไทม์
    stream: null,
    torchOn: false,
    camLockOn: false,
    autoHold: true,
    liveTimerId: null,
    stabilizer: new Engine.FrameStabilizer(10),

    // สถานะภาพนิ่ง & ROI
    hasPhoto: false,
    isDemoPhoto: false,
    activePicker: "white", // "white" | "sample"
    dragging: false,
    roiWhite:  { xRatio: 0.30, yRatio: 0.50, rRatio: 0.085 },
    roiSample: { xRatio: 0.70, yRatio: 0.50, rRatio: 0.085 },
    dilutionFactor: 1,
    latestAnalysis: null,

    // ตัวจับเวลาปฏิกิริยา
    timerSec: 600,
    timerRunning: false,
    timerId: null
  };

  const videoEl = document.getElementById("cameraVideo");
  const canvasEl = document.getElementById("analysisCanvas");
  const ctx = canvasEl.getContext("2d", { willReadFrequently: true });
  const offscreenCanvas = document.createElement("canvas");
  const offCtx = offscreenCanvas.getContext("2d", { willReadFrequently: true });

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  /* =========================================================================
     1. LocalStorage (try/catch) & โมเดลสอบเทียบ
     ========================================================================= */
  function rebuildCalModel() {
    state.calModel = Engine.buildCalibrationModel(state.calPoints);
  }

  function saveLocal() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          theme: state.theme,
          isCalibratedReal: state.isCalibratedReal,
          autoHold: state.autoHold,
          roiRadius: state.roiWhite.rRatio,
          calPoints: state.calPoints,
          history: state.history.slice(-250)
        })
      );
    } catch (e) {
      console.warn("Storage unavailable:", e);
    }
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (obj.theme) state.theme = obj.theme;
      if (typeof obj.isCalibratedReal === "boolean") state.isCalibratedReal = obj.isCalibratedReal;
      if (typeof obj.autoHold === "boolean") state.autoHold = obj.autoHold;
      if (typeof obj.roiRadius === "number") {
        state.roiWhite.rRatio = obj.roiRadius;
        state.roiSample.rRatio = obj.roiRadius;
      }
      if (Array.isArray(obj.calPoints) && obj.calPoints.length >= 2) {
        state.calPoints = obj.calPoints.map((p) => ({
          ppb: Number(p.ppb),
          L: Number(p.L),
          a: Number(p.a),
          b: Number(p.b),
          reps: Array.isArray(p.reps) ? p.reps : []
        }));
      }
      if (Array.isArray(obj.history)) state.history = obj.history;
    } catch (e) {
      console.warn("Load storage error:", e);
    }
  }

  /* =========================================================================
     2. กล้องสดเรียลไทม์ (10 fps) + Pro Lock + Auto-Hold
     ========================================================================= */
  function showCameraAlert(msg, type) {
    const box = document.getElementById("cameraAlert");
    box.textContent = msg;
    box.className = "alert " + (type || "warn");
  }

  function hideCameraAlert() {
    document.getElementById("cameraAlert").className = "alert hidden";
  }

  function updateReticlePositions() {
    const gw = document.getElementById("guideWhite");
    const gs = document.getElementById("guideSample");
    const overlay = document.getElementById("reticleOverlay");
    const boxW = overlay.clientWidth || 1;
    const boxH = overlay.clientHeight || 1;
    const vw = videoEl.videoWidth || boxW;
    const vh = videoEl.videoHeight || boxH;

    // คำนวณตำแหน่งและขนาดจริงของวิดีโอภายในกรอบ object-fit: contain (กันการคลาดเคลื่อนในจอแนวตั้ง/16:9)
    const scale = Math.min(boxW / vw, boxH / vh);
    const dispW = vw * scale;
    const dispH = vh * scale;
    const offX = (boxW - dispW) / 2;
    const offY = (boxH - dispH) / 2;
    const sidePx = Math.max(24, state.roiWhite.rRatio * 2 * Math.min(dispW, dispH));

    gw.style.left = `${offX + state.roiWhite.xRatio * dispW}px`;
    gw.style.top = `${offY + state.roiWhite.yRatio * dispH}px`;
    gw.style.width = `${sidePx}px`;
    gw.style.height = `${sidePx}px`;

    gs.style.left = `${offX + state.roiSample.xRatio * dispW}px`;
    gs.style.top = `${offY + state.roiSample.yRatio * dispH}px`;
    gs.style.width = `${sidePx}px`;
    gs.style.height = `${sidePx}px`;
  }

  function stopLiveLoop() {
    if (state.liveTimerId !== null) {
      clearInterval(state.liveTimerId);
      state.liveTimerId = null;
    }
  }

  function stopCamera() {
    stopLiveLoop();
    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
      state.stream = null;
    }
    state.torchOn = false;
    state.camLockOn = false;
    document.getElementById("btnToggleTorch").classList.add("hidden");
    document.getElementById("btnLockCamera").classList.add("hidden");
    document.getElementById("btnCaptureFrame").classList.add("hidden");
    document.getElementById("btnStopCamera").classList.add("hidden");
    document.getElementById("reticleOverlay").classList.add("hidden");
  }

  async function startRearCamera() {
    hideCameraAlert();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showCameraAlert(
        "เบราว์เซอร์นี้ไม่อนุญาตเปิดกล้องสด (มักเกิดเมื่อเปิดไฟล์จากเครื่องโดยตรงไม่ใช่ https://) — ใช้ปุ่ม '🖼️ ถ่ายด้วยแอปกล้อง / เลือกรูป' ได้ทันที หรืออัปโหลดขึ้น GitHub Pages ครับ",
        "warn"
      );
      return;
    }

    stopCamera();
    state.stabilizer.reset();
    state.hasPhoto = false;
    state.isDemoPhoto = false;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 960 },
          frameRate: { ideal: 30 }
        },
        audio: false
      });

      state.stream = stream;
      videoEl.srcObject = stream;
      await videoEl.play();

      document.getElementById("cameraPlaceholder").classList.add("hidden");
      canvasEl.classList.add("hidden");
      videoEl.classList.remove("hidden");
      document.getElementById("reticleOverlay").classList.remove("hidden");
      document.getElementById("btnCaptureFrame").classList.remove("hidden");
      document.getElementById("btnStopCamera").classList.remove("hidden");
      document.getElementById("roiAdjustBar").classList.remove("hidden");
      document.getElementById("demoTagScan").style.display = "none";
      updateReticlePositions();

      // ตรวจสอบความสามารถพิเศษของกล้อง (Torch + Manual WB/Exposure Lock)
      const track = stream.getVideoTracks()[0];
      const caps = track && track.getCapabilities ? track.getCapabilities() : {};

      const btnTorch = document.getElementById("btnToggleTorch");
      if (caps.torch) {
        btnTorch.classList.remove("hidden");
        btnTorch.textContent = "🔦 เปิดไฟฉาย";
      }

      const btnLock = document.getElementById("btnLockCamera");
      const canLock =
        (Array.isArray(caps.whiteBalanceMode) && caps.whiteBalanceMode.includes("manual")) ||
        (Array.isArray(caps.exposureMode) && caps.exposureMode.includes("manual"));
      if (canLock) {
        btnLock.classList.remove("hidden");
        btnLock.textContent = "🔓 ล็อกแสง";
      }

      // พยายามตั้งค่าโฟกัสต่อเนื่องถ้ากล้องรองรับ
      if (Array.isArray(caps.focusMode) && caps.focusMode.includes("continuous")) {
        track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(() => {});
      }

      // เริ่มลูปวิเคราะห์สีแบบเรียลไทม์ 10 Hz (ทุก 100 ms)
      startLiveLoop();
    } catch (err) {
      showCameraAlert(
        "ไม่สามารถเปิดกล้องได้ (" + err.message + ") — อนุญาตสิทธิ์กล้อง หรือใช้ปุ่ม '🖼️ ถ่ายด้วยแอปกล้อง / เลือกรูป' แทนครับ",
        "error"
      );
    }
  }

  function startLiveLoop() {
    stopLiveLoop();
    state.liveTimerId = setInterval(() => {
      if (!state.stream || videoEl.readyState < 2) return;
      const vw = videoEl.videoWidth;
      const vh = videoEl.videoHeight;
      if (!vw || !vh) return;

      const t0 = performance.now();
      const frameRes = Engine.analyzeSourceFrame(
        videoEl,
        vw,
        vh,
        state.roiWhite,
        state.roiSample,
        state.calModel
      );
      const summary = state.stabilizer.push(frameRes);
      const dtMs = Math.max(0.5, performance.now() - t0);

      updateLiveHudAndStability(summary, dtMs);
      state.latestAnalysis = {
        ...summary,
        t: new Date().toISOString().slice(0, 19),
        isDemo: false
      };
      renderAnalysisResult(false);

      // หากเปิด Auto-Hold และสัญญาณนิ่งครบ 8 เฟรม ล็อกภาพและผลอัตโนมัติ!
      if (state.autoHold && summary.isStable) {
        beepShort(1046, 90);
        captureCurrentVideoFrame(true, summary);
      }
    }, 100);
  }

  function updateLiveHudAndStability(summary, dtMs) {
    const hudLeft = document.getElementById("hudLivePpb");
    const hudRight = document.getElementById("hudLiveSpeed");
    const fill = document.getElementById("stabilityFill");
    const label = document.getElementById("stabilityText");

    if (!summary) return;
    const livePpb = summary.ppb * (state.dilutionFactor || 1);
    hudLeft.textContent = `สด: ${livePpb.toFixed(1)} ppb (ΔE₀₀ ${summary.dE00.toFixed(1)})`;
    hudRight.textContent = `${dtMs.toFixed(1)} ms | นิ่ง ${summary.stabilityPct}%`;

    fill.style.width = `${summary.stabilityPct}%`;
    fill.style.background = summary.isStable ? "#22c55e" : summary.stabilityPct >= 60 ? "#eab308" : "#3b82f6";
    label.textContent = summary.isStable
      ? `นิ่งพร้อมล็อกค่า (เฉลี่ย ${summary.frameCount} เฟรม, ±${summary.ppbSd.toFixed(2)} ppb)`
      : `กำลังเฉลี่ย ${summary.frameCount}/10 เฟรม (±${summary.ppbSd.toFixed(2)} ppb) — ถือมือนิ่งๆ ~1.5 วินาที`;
  }

  function captureCurrentVideoFrame(wasAutoLocked, precomputedSummary) {
    if (!state.stream || videoEl.readyState < 2) return;
    drawImageAndAnalyze(videoEl, false, precomputedSummary);
    stopCamera();
    if (wasAutoLocked) {
      document.getElementById("resultModeBadge").textContent =
        `🔒 ล็อกอัตโนมัติ (เฉลี่ย ${precomputedSummary.frameCount} เฟรม)`;
    }
  }

  async function toggleTorch() {
    if (!state.stream) return;
    const track = state.stream.getVideoTracks()[0];
    if (!track || !track.applyConstraints) return;
    try {
      state.torchOn = !state.torchOn;
      await track.applyConstraints({ advanced: [{ torch: state.torchOn }] });
      document.getElementById("btnToggleTorch").textContent = state.torchOn ? "🔦 แฟลช: เปิด" : "🔦 แฟลช: ปิด";
    } catch (_) {
      showCameraAlert("อุปกรณ์นี้ไม่รองรับการเปิดแฟลชผ่านเบราว์เซอร์", "warn");
    }
  }

  async function toggleCameraLock() {
    if (!state.stream) return;
    const track = state.stream.getVideoTracks()[0];
    if (!track || !track.getCapabilities) return;
    const caps = track.getCapabilities();
    try {
      state.camLockOn = !state.camLockOn;
      const adv = {};
      if (Array.isArray(caps.whiteBalanceMode)) {
        adv.whiteBalanceMode = state.camLockOn && caps.whiteBalanceMode.includes("manual") ? "manual" : "continuous";
      }
      if (Array.isArray(caps.exposureMode)) {
        adv.exposureMode = state.camLockOn && caps.exposureMode.includes("manual") ? "manual" : "continuous";
      }
      await track.applyConstraints({ advanced: [adv] });
      document.getElementById("btnLockCamera").textContent = state.camLockOn ? "🔒 ล็อกแสงแล้ว" : "🔓 ล็อกแสงกล้อง";
    } catch (_) {
      showCameraAlert("กล้องรุ่นนี้ไม่รองรับการล็อกแสงผ่านเว็บ", "warn");
    }
  }

  /* =========================================================================
     3. วิเคราะห์ภาพนิ่งบนแคนวาส & วาดกรอบ ROI
     ========================================================================= */
  function drawImageAndAnalyze(sourceEl, isDemo, precomputedSummary) {
    const srcW = sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width;
    const srcH = sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height;
    if (!srcW || !srcH) return;

    const maxSide = 960;
    const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
    const w = Math.round(srcW * scale);
    const h = Math.round(srcH * scale);

    offscreenCanvas.width = w;
    offscreenCanvas.height = h;
    offCtx.drawImage(sourceEl, 0, 0, w, h);

    canvasEl.width = w;
    canvasEl.height = h;
    state.hasPhoto = true;
    state.isDemoPhoto = Boolean(isDemo);

    videoEl.classList.add("hidden");
    document.getElementById("cameraPlaceholder").classList.add("hidden");
    document.getElementById("reticleOverlay").classList.add("hidden");
    canvasEl.classList.remove("hidden");
    document.getElementById("roiAdjustBar").classList.remove("hidden");
    document.getElementById("demoTagScan").style.display = isDemo ? "inline-flex" : "none";

    analyzeCurrentCanvas(precomputedSummary);
  }

  function drawRoiBoxOnCanvas(roi, color, label) {
    const w = canvasEl.width;
    const h = canvasEl.height;
    const cx = roi.xRatio * w;
    const cy = roi.yRatio * h;
    const half = Math.max(8, roi.rRatio * Math.min(w, h));

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(2, w / 240);
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(cx - half, cy - half, half * 2, half * 2);

    ctx.fillStyle = "rgba(0,0,0,0.68)";
    ctx.fillRect(cx - half, Math.max(0, cy - half - 22), Math.max(84, half * 2), 20);
    ctx.fillStyle = color;
    ctx.font = `bold ${Math.max(12, Math.round(w / 48))}px sans-serif`;
    ctx.fillText(label, cx - half + 5, Math.max(15, cy - half - 6));
    ctx.restore();
  }

  function analyzeCurrentCanvas(overrideSummary) {
    if (!state.hasPhoto) return;
    const w = offscreenCanvas.width;
    const h = offscreenCanvas.height;

    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(offscreenCanvas, 0, 0);
    drawRoiBoxOnCanvas(state.roiWhite, "#ffffff", "แผ่นขาว");
    drawRoiBoxOnCanvas(state.roiSample, "#facc15", "แถบทดสอบ");

    const result =
      overrideSummary ||
      Engine.analyzeSourceFrame(offscreenCanvas, w, h, state.roiWhite, state.roiSample, state.calModel);

    state.latestAnalysis = {
      ...result,
      frameCount: result.frameCount || 1,
      ppbSd: result.ppbSd || 0,
      t: new Date().toISOString().slice(0, 19),
      isDemo: state.isDemoPhoto
    };
    renderAnalysisResult(true);
  }

  function renderAnalysisResult(isFinalSnapshot) {
    const res = state.latestAnalysis;
    if (!res) return;

    const factor = state.dilutionFactor || 1;
    const finalPpb = res.ppb * factor;
    let finalStatus = res.status;
    if (finalStatus !== "unsure") {
      if (finalPpb < 5) finalStatus = "green";
      else if (finalPpb <= 10) finalStatus = "yellow";
      else finalStatus = "red";
    }

    const box = document.getElementById("resultBox");
    const modeBadge = document.getElementById("resultModeBadge");
    const labConfirm = document.getElementById("resLabConfirm");
    const lightAlert = document.getElementById("lightQualityAlert");
    const btnSave = document.getElementById("btnSaveResult");

    box.className = "result-box " + finalStatus;
    document.getElementById("resPpb").textContent = finalPpb.toFixed(1);
    document.getElementById("resUncertainty").textContent =
      (res.frameCount > 1
        ? `เฉลี่ย ${res.frameCount} เฟรม (±${(res.ppbSd * factor).toFixed(2)} ppb)`
        : "วัดจากภาพนิ่ง 1 เฟรม") +
      (factor > 1 ? ` • คูณเจือจาง ×${factor}` : "");

    document.getElementById("outDeltaE00").textContent = res.dE00.toFixed(2);
    document.getElementById("outDeltaE76").textContent = res.dE76.toFixed(2);
    document.getElementById("outLabL").textContent = res.lab.L.toFixed(1);
    document.getElementById("outLabA").textContent = res.lab.a.toFixed(1);
    document.getElementById("outLabB").textContent = res.lab.b.toFixed(1);
    document.getElementById("outChroma").textContent = `${res.lab.C.toFixed(1)} / ${res.lab.h.toFixed(0)}°`;

    document.getElementById("diagGains").textContent =
      `kR=${res.gains.kR.toFixed(2)}, kG=${res.gains.kG.toFixed(2)}, kB=${res.gains.kB.toFixed(2)}`;
    document.getElementById("diagUniformity").textContent =
      `SD ความสว่างแผ่นทดสอบ = ${res.sample.lumSd.toFixed(1)} • พิกเซลขาวอิ่มตัว = ${res.white.clippedPct.toFixed(1)}%`;

    document.getElementById("swatchWhite").style.background =
      `rgb(${Math.round(res.white.r)},${Math.round(res.white.g)},${Math.round(res.white.b)})`;
    document.getElementById("swatchSampleRaw").style.background =
      `rgb(${Math.round(res.sample.r)},${Math.round(res.sample.g)},${Math.round(res.sample.b)})`;
    document.getElementById("swatchSampleCorr").style.background =
      `rgb(${Math.round(res.corrRgb.r)},${Math.round(res.corrRgb.g)},${Math.round(res.corrRgb.b)})`;

    const statusTexts = {
      green: [
        "🟢 น่าจะปลอดภัย — ยังไม่พบสารหนูเกินเกณฑ์",
        "✅ ใช้อุปโภคบริโภคได้ตามปกติ แต่ควรตรวจซ้ำเป็นระยะ (เป็นผลคัดกรองเบื้องต้น)",
        "เกณฑ์ปลอดภัยน้ำดื่ม ≤ 10 ppb"
      ],
      yellow: [
        "🟡 ควรระวัง — เริ่มพบสารหนูใกล้จุดอันตราย (5–10 ppb)",
        "⚠️ อย่าเพิ่งใช้น้ำนี้ดื่มหรือชงนมเด็ก และควรนำตัวอย่างส่งตรวจยืนยันที่ รพ.สต. / สาธารณสุข (หมายเหตุ: การต้มน้ำไม่ช่วยให้สารหนูหายไป)",
        "ค่าอยู่กึ่งกลางใกล้จุดเกณฑ์ 10 ppb"
      ],
      red: [
        "🔴 อันตราย! พบสารหนูเกินเกณฑ์ — ห้ามดื่ม ห้ามทำอาหาร",
        "⛔ หยุดใช้น้ำนี้ดื่มและทำอาหารทันที! การต้มน้ำไม่ช่วยกำจัดสารหนู ให้ใช้น้ำดื่มสะอาดแหล่งอื่นแทน และแจ้ง อสม. / รพ.สต. ส่งตรวจยืนยัน",
        "เกินเกณฑ์ปลอดภัยน้ำดื่ม 10 ppb (0.01 mg/L)"
      ],
      unsure: [
        "⚪ อ่านผลไม่ชัด — กรุณาลองถ่ายใหม่อีกครั้ง",
        "📸 ลองขยับไปในที่แสงสม่ำเสมอ ไม่มืดหรือสว่างจ้าเกินไป หรือถ้าสีแผ่นตรวจเข้มมากผิดปกติ ให้หยุดดื่มและติดต่อ อสม. / รพ.สต.",
        "แสงไม่เหมาะสมหรือสีเข้มเกินช่วงวัด"
      ]
    };

    const [title, advice, doh] = statusTexts[finalStatus];
    document.getElementById("resStatusTitle").textContent = title;
    document.getElementById("resActionAdvice").textContent = advice;
    document.getElementById("resDohLevel").textContent = doh + (res.isDemo ? " [ภาพจำลองสำหรับทดลองดู]" : "");

    if (isFinalSnapshot) {
      modeBadge.className = "badge " + finalStatus;
      modeBadge.textContent = res.isDemo
        ? "ภาพจำลองสาธิต"
        : state.isCalibratedReal
        ? "เทียบสีชุดตรวจจริงแล้ว"
        : "เทียบสีตัวอย่างเริ่มต้น";
    } else {
      modeBadge.className = "badge " + finalStatus;
      modeBadge.textContent = `กำลังสแกนสด (${res.frameCount} ภาพ)`;
    }

    if (finalStatus === "yellow" || finalStatus === "red" || finalStatus === "unsure") {
      labConfirm.classList.remove("hidden");
    } else {
      labConfirm.classList.add("hidden");
    }

    if (res.warnings.length > 0) {
      lightAlert.className = "alert warn";
      lightAlert.textContent = "⚠️ คำแนะนำเรื่องแสง: " + res.warnings.join(" • ");
    } else {
      lightAlert.className = "alert success";
      lightAlert.textContent = "✅ แสงสว่างพอดีและปรับสมดุลสีขาวให้แล้ว";
    }

    btnSave.disabled = false;
    document.getElementById("btnCopyShare").disabled = false;
  }

  function createDemoTestImage() {
    state.roiWhite.xRatio = 0.30;
    state.roiWhite.yRatio = 0.50;
    state.roiSample.xRatio = 0.70;
    state.roiSample.yRatio = 0.50;

    const tmp = document.createElement("canvas");
    tmp.width = 640;
    tmp.height = 480;
    const c = tmp.getContext("2d");

    c.fillStyle = "#262c36";
    c.fillRect(0, 0, 640, 480);

    // แผ่นขาวใต้แสงหลอดไฟอมเหลือง
    c.fillStyle = "#f4edd8";
    c.fillRect(95, 130, 195, 220);

    // แถบตรวจด้านขวา
    c.fillStyle = "#efe9d6";
    c.fillRect(375, 90, 145, 300);

    const presets = ["#efe9d6", "#edd472", "#e3af46", "#c6772f"];
    c.fillStyle = presets[Math.floor(Math.random() * presets.length)];
    c.fillRect(400, 185, 95, 110);

    c.fillStyle = "#ffffff";
    c.font = "bold 18px sans-serif";
    c.fillText("ภาพจำลองสำหรับทดสอบแอป (ไม่ใช่ผลจริง)", 135, 42);

    drawImageAndAnalyze(tmp, true);
  }

  /* =========================================================================
     4. สอบเทียบชุดตรวจ (รองรับสูงสุด 3 ซ้ำ/ระดับ + คำนวณค่าเฉลี่ยอัตโนมัติ)
     ========================================================================= */
  function renderCalibrationTab() {
    const badge = document.getElementById("calStatusBadge");
    badge.className = state.isCalibratedReal ? "badge green" : "badge demo";
    badge.textContent = state.isCalibratedReal
      ? "✅ สอบเทียบกับชุดตรวจจริงแล้ว"
      : "ใช้ค่าสีมาตรฐานตัวอย่าง (ยังไม่สอบเทียบจริง)";

    const blank = state.calPoints.find((p) => p.ppb === 0) || state.calPoints[0];
    const tbody = document.getElementById("calTableBody");

    tbody.innerHTML = state.calPoints
      .map((pt, idx) => {
        const dE00 = Engine.deltaE2000(blank, pt).toFixed(2);
        const repCount = pt.reps ? pt.reps.length : 0;
        return `
          <tr>
            <td><strong>${pt.ppb} ppb</strong><div class="muted" style="font-size:0.75rem;">ซ้ำที่เก็บ: ${repCount}/3</div></td>
            <td><input class="compact cal-num" data-idx="${idx}" data-k="L" type="number" step="0.1" value="${pt.L.toFixed(1)}" /></td>
            <td><input class="compact cal-num" data-idx="${idx}" data-k="a" type="number" step="0.1" value="${pt.a.toFixed(1)}" /></td>
            <td><input class="compact cal-num" data-idx="${idx}" data-k="b" type="number" step="0.1" value="${pt.b.toFixed(1)}" /></td>
            <td><strong>${dE00}</strong></td>
            <td>
              <div style="display:flex;gap:4px;">
                <button type="button" class="sm primary cal-add-rep" data-idx="${idx}" title="เพิ่มค่าจากภาพล่าสุดเพื่อเฉลี่ยสูงสุด 3 ซ้ำ">+ เก็บซ้ำ</button>
                <button type="button" class="sm cal-clear-rep" data-idx="${idx}" title="ล้างซ้ำระดับนี้">↺</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    tbody.querySelectorAll(".cal-num").forEach((inp) => {
      inp.addEventListener("input", () => {
        const val = parseFloat(inp.value);
        if (!Number.isFinite(val)) return;
        const idx = Number(inp.dataset.idx);
        state.calPoints[idx][inp.dataset.k] = val;
        state.calPoints[idx].reps = [];
        state.isCalibratedReal = true;
        rebuildCalModel();
        saveLocal();

        // อัปเดตคอลัมน์ ΔE00 ของทุกแถวและป้ายสถานะโดยไม่รบกวนการพิมพ์
        const blank = state.calPoints.find((p) => p.ppb === 0) || state.calPoints[0];
        tbody.querySelectorAll("tr").forEach((tr, rIdx) => {
          if (tr.children[4] && state.calPoints[rIdx]) {
            tr.children[4].innerHTML = `<strong>${Engine.deltaE2000(blank, state.calPoints[rIdx]).toFixed(2)}</strong>`;
          }
        });
        const badge = document.getElementById("calStatusBadge");
        badge.className = "badge green";
        badge.textContent = "✅ สอบเทียบกับชุดตรวจจริงแล้ว";
        renderCalCurveSvg();
      });
    });

    tbody.querySelectorAll(".cal-add-rep").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!state.latestAnalysis) {
          alert("กรุณาถ่ายภาพหรือสแกนแถบในแท็บ '📷 ตรวจด้วยกล้อง' ก่อนดึงค่าครับ");
          return;
        }
        const idx = Number(btn.dataset.idx);
        const pt = state.calPoints[idx];
        if (!Array.isArray(pt.reps)) pt.reps = [];
        if (pt.reps.length >= 3) pt.reps.shift();
        pt.reps.push({
          L: state.latestAnalysis.lab.L,
          a: state.latestAnalysis.lab.a,
          b: state.latestAnalysis.lab.b
        });
        const n = pt.reps.length;
        pt.L = pt.reps.reduce((s, r) => s + r.L, 0) / n;
        pt.a = pt.reps.reduce((s, r) => s + r.a, 0) / n;
        pt.b = pt.reps.reduce((s, r) => s + r.b, 0) / n;
        state.isCalibratedReal = true;
        rebuildCalModel();
        saveLocal();
        renderCalibrationTab();
      });
    });

    tbody.querySelectorAll(".cal-clear-rep").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.idx);
        state.calPoints[idx].reps = [];
        saveLocal();
        renderCalibrationTab();
      });
    });

    renderCalCurveSvg();
  }

  function renderCalCurveSvg() {
    const svg = document.getElementById("calCurveSvg");
    const pts = state.calModel.points;
    const W = 540, H = 240;
    const pad = { top: 20, right: 20, bottom: 38, left: 52 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const maxX = Math.max(50, ...pts.map((p) => p.ppb));
    const maxY = Math.max(10, ...pts.map((p) => p.dE00)) * 1.15;
    const xFor = (x) => pad.left + (x / maxX) * plotW;
    const yFor = (y) => pad.top + plotH - (y / maxY) * plotH;

    const parts = [];
    for (let s = 0; s <= 4; s++) {
      const yv = (maxY / 4) * s;
      parts.push(`<line x1="${pad.left}" y1="${yFor(yv)}" x2="${W - pad.right}" y2="${yFor(yv)}" stroke="currentColor" stroke-opacity="0.12" />`);
      parts.push(`<text x="${pad.left - 6}" y="${yFor(yv) + 4}" text-anchor="end" font-size="11" fill="currentColor" opacity="0.75">${yv.toFixed(0)}</text>`);
    }

    parts.push(`<line x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${H - pad.bottom}" stroke="currentColor" stroke-opacity="0.4" />`);
    parts.push(`<line x1="${pad.left}" y1="${H - pad.bottom}" x2="${W - pad.right}" y2="${H - pad.bottom}" stroke="currentColor" stroke-opacity="0.4" />`);
    parts.push(`<text x="${pad.left + plotW / 2}" y="${H - 8}" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor">ความเข้มข้นสารหนู (ppb)</text>`);
    parts.push(`<text x="15" y="${pad.top + plotH / 2}" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor" transform="rotate(-90 15 ${pad.top + plotH / 2})">ΔE₀₀ (CIEDE2000)</text>`);

    // วาดเส้นโค้ง PCHIP จริงโดยสุ่ม 45 จุดตลอดช่วง ΔE00
    if (state.calModel.clean.length >= 2) {
      const steps = 45;
      const maxDe = state.calModel.maxDE00;
      const curvePts = [];
      for (let i = 0; i <= steps; i++) {
        const dE = (maxDe * i) / steps;
        const est = Engine.evaluatePpbFromDe(state.calModel, dE);
        curvePts.push(`${xFor(est.ppb).toFixed(1)},${yFor(dE).toFixed(1)}`);
      }
      parts.push(`<polyline fill="none" stroke="#2563eb" stroke-width="2.5" points="${curvePts.join(" ")}" />`);
    }

    pts.forEach((p) => {
      parts.push(`<circle cx="${xFor(p.ppb)}" cy="${yFor(p.dE00)}" r="5" fill="#2563eb" stroke="#fff" stroke-width="1.5" />`);
      parts.push(`<text x="${xFor(p.ppb)}" y="${H - pad.bottom + 16}" text-anchor="middle" font-size="11" fill="currentColor">${p.ppb}</text>`);
    });

    svg.innerHTML = parts.join("");

    const qBox = document.getElementById("calQualityMsg");
    if (state.calModel.isMonotonic) {
      qBox.className = "alert success";
      qBox.textContent = "✅ กราฟสอบเทียบ CIEDE2000 (ΔE₀₀) เพิ่มขึ้นต่อเนื่องทุกระดับ ใช้คำนวณแบบ PCHIP ได้แม่นยำ";
    } else {
      qBox.className = "alert warn";
      qBox.textContent = "⚠️ มีบางระดับที่ ΔE₀₀ ไม่เรียงลำดับเพิ่มขึ้น (ระบบจะข้ามจุดที่ซ้อนทับให้อัตโนมัติ) แนะนำถ่ายสอบเทียบใหม่ใต้แสงคงที่";
    }
  }

  /* =========================================================================
     5. ประวัติ + ส่งออก CSV + ตัวจับเวลา + เสียงเตือน
     ========================================================================= */
  function renderHistoryTab() {
    document.getElementById("historyCount").textContent = state.history.length;
    document.getElementById("tabHistCount").textContent = state.history.length;
    const tbody = document.getElementById("historyTableBody");
    if (state.history.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:20px;">ยังไม่มีประวัติผลตรวจน้ำที่บันทึกไว้</td></tr>';
      return;
    }
    const statusThai = {
      green: "🟢 น่าจะปลอดภัย (<5)",
      yellow: "🟡 ควรระวัง (5–10)",
      red: "🔴 อันตราย (>10)",
      unsure: "⚪ อ่านไม่ชัด"
    };
    tbody.innerHTML = state.history
      .slice()
      .reverse()
      .map((item, idx) => `
        <tr>
          <td>${state.history.length - idx}</td>
          <td>${item.t.replace("T", " ")}</td>
          <td><span class="badge ${item.status}">${statusThai[item.status] || item.status}</span></td>
          <td><strong>${item.ppb.toFixed(1)}</strong></td>
          <td>${(item.note || "-") + (item.isDemo ? " [ภาพจำลอง]" : "")}</td>
        </tr>
      `)
      .join("");
  }

  function beepShort(freq, ms) {
    try {
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = "sine";
      osc.frequency.value = freq || 880;
      gain.gain.value = 0.15;
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start();
      setTimeout(() => {
        osc.stop();
        ac.close();
      }, ms || 250);
    } catch (_) {}
  }

  function updateTimerDisplay() {
    const m = String(Math.floor(state.timerSec / 60)).padStart(2, "0");
    const s = String(state.timerSec % 60).padStart(2, "0");
    document.getElementById("timerDisplay").textContent = `${m}:${s}`;
  }

  function applyTheme() {
    const root = document.documentElement;
    const btn = document.getElementById("btnToggleTheme");
    if (state.theme === "light") {
      root.setAttribute("data-theme", "light");
      btn.textContent = "☀️ สว่าง";
    } else if (state.theme === "dark") {
      root.setAttribute("data-theme", "dark");
      btn.textContent = "🌙 มืด";
    } else {
      root.removeAttribute("data-theme");
      btn.textContent = "🌓 อัตโนมัติ";
    }
  }

  /* =========================================================================
     6. ผูก Events (ปุ่มกล้อง, ลาก/แตะย้าย ROI, Auto-Hold, ประวัติ, การ์ดพิมพ์)
     ========================================================================= */
  function getPointerRatios(ev, targetEl, naturalW, naturalH) {
    const rect = targetEl.getBoundingClientRect();
    const scale = Math.min(rect.width / naturalW, rect.height / naturalH);
    const dispW = naturalW * scale;
    const dispH = naturalH * scale;
    const offX = (rect.width - dispW) / 2;
    const offY = (rect.height - dispH) / 2;

    return {
      xRatio: clamp((ev.clientX - rect.left - offX) / dispW, 0.07, 0.93),
      yRatio: clamp((ev.clientY - rect.top - offY) / dispH, 0.07, 0.93)
    };
  }

  function autoPickCloserRoi(xRatio, yRatio) {
    const dWhite = Math.hypot(xRatio - state.roiWhite.xRatio, yRatio - state.roiWhite.yRatio);
    const dSample = Math.hypot(xRatio - state.roiSample.xRatio, yRatio - state.roiSample.yRatio);
    const hitLimit = state.roiWhite.rRatio * 1.6;
    if (dWhite <= hitLimit || dSample <= hitLimit) {
      state.activePicker = dWhite <= dSample ? "white" : "sample";
      document.getElementById("btnPickWhite").classList.toggle("primary", state.activePicker === "white");
      document.getElementById("btnPickSample").classList.toggle("primary", state.activePicker === "sample");
    }
  }

  function moveActiveRoiTo(xRatio, yRatio) {
    if (state.activePicker === "white") {
      state.roiWhite.xRatio = xRatio;
      state.roiWhite.yRatio = yRatio;
    } else {
      state.roiSample.xRatio = xRatio;
      state.roiSample.yRatio = yRatio;
    }
  }

  function setupEvents() {
    // สลับแท็บ (ปิดกล้องอัตโนมัติเมื่อออกจากหน้าตรวจน้ำเพื่อประหยัดแบตเตอรี่)
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        document.getElementById(btn.dataset.tab).classList.add("active");
        if (btn.dataset.tab !== "tab-scan" && state.stream) {
          stopCamera();
          if (!state.hasPhoto) {
            document.getElementById("cameraPlaceholder").classList.remove("hidden");
            videoEl.classList.add("hidden");
          }
        }
      });
    });

    document.getElementById("btnToggleTheme").addEventListener("click", () => {
      const order = ["auto", "light", "dark"];
      state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
      saveLocal();
      applyTheme();
    });

    // กล้องสด & โหมด Auto-Hold
    document.getElementById("btnStartCamera").addEventListener("click", startRearCamera);
    document.getElementById("btnStopCamera").addEventListener("click", () => {
      stopCamera();
      if (!state.hasPhoto) {
        document.getElementById("cameraPlaceholder").classList.remove("hidden");
        videoEl.classList.add("hidden");
      }
    });
    document.getElementById("btnToggleTorch").addEventListener("click", toggleTorch);
    document.getElementById("btnLockCamera").addEventListener("click", toggleCameraLock);
    document.getElementById("btnCaptureFrame").addEventListener("click", () => {
      const summary = state.stabilizer.getSummary();
      captureCurrentVideoFrame(false, summary);
    });
    window.addEventListener("resize", () => {
      if (state.stream) updateReticlePositions();
    });
    videoEl.addEventListener("loadedmetadata", () => {
      if (state.stream) updateReticlePositions();
    });

    const chkAutoHold = document.getElementById("chkAutoHold");
    chkAutoHold.checked = state.autoHold;
    chkAutoHold.addEventListener("change", () => {
      state.autoHold = chkAutoHold.checked;
      saveLocal();
    });

    document.getElementById("filePhotoInput").addEventListener("change", (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      stopCamera();
      const img = new Image();
      img.onload = () => {
        drawImageAndAnalyze(img, false);
        URL.revokeObjectURL(img.src);
      };
      img.src = URL.createObjectURL(file);
      ev.target.value = "";
    });

    // ปุ่มเลือกกรอบ + ปรับขนาดกรอบ ROI
    document.getElementById("btnPickWhite").addEventListener("click", () => {
      state.activePicker = "white";
      document.getElementById("btnPickWhite").classList.add("primary");
      document.getElementById("btnPickSample").classList.remove("primary");
    });
    document.getElementById("btnPickSample").addEventListener("click", () => {
      state.activePicker = "sample";
      document.getElementById("btnPickSample").classList.add("primary");
      document.getElementById("btnPickWhite").classList.remove("primary");
    });
    document.getElementById("roiSizeSelect").addEventListener("change", (ev) => {
      const r = Number(ev.target.value);
      state.roiWhite.rRatio = r;
      state.roiSample.rRatio = r;
      saveLocal();
      updateReticlePositions();
      if (state.hasPhoto) analyzeCurrentCanvas();
    });
    document.getElementById("btnReanalyze").addEventListener("click", () => {
      if (state.hasPhoto) analyzeCurrentCanvas();
    });
    document.getElementById("btnResetRoi").addEventListener("click", () => {
      state.roiWhite.xRatio = 0.30;
      state.roiWhite.yRatio = 0.50;
      state.roiSample.xRatio = 0.70;
      state.roiSample.yRatio = 0.50;
      updateReticlePositions();
      state.stabilizer.reset();
      if (state.hasPhoto) analyzeCurrentCanvas();
    });

    // ลาก/แตะย้ายกรอบได้ทั้งบนกล้องสดและภาพนิ่ง (แตะใกล้กรอบไหนจะเลือกกรอบนั้นอัตโนมัติ)
    const viewport = document.getElementById("viewportBox");
    viewport.addEventListener("pointerdown", (ev) => {
      if (!state.stream && !state.hasPhoto) return;
      state.dragging = true;
      handleViewportPointer(ev, true);
    });
    viewport.addEventListener("pointermove", (ev) => {
      if (!state.dragging) return;
      handleViewportPointer(ev, false);
    });
    window.addEventListener("pointerup", () => {
      state.dragging = false;
    });

    function handleViewportPointer(ev, isStart) {
      if (state.stream && videoEl.videoWidth) {
        const pt = getPointerRatios(ev, videoEl, videoEl.videoWidth, videoEl.videoHeight);
        if (isStart) autoPickCloserRoi(pt.xRatio, pt.yRatio);
        moveActiveRoiTo(pt.xRatio, pt.yRatio);
        updateReticlePositions();
        state.stabilizer.reset();
      } else if (state.hasPhoto && canvasEl.width) {
        const pt = getPointerRatios(ev, canvasEl, canvasEl.width, canvasEl.height);
        if (isStart) autoPickCloserRoi(pt.xRatio, pt.yRatio);
        moveActiveRoiTo(pt.xRatio, pt.yRatio);
        analyzeCurrentCanvas();
      }
    }

    document.getElementById("dilutionSelect").addEventListener("change", (ev) => {
      state.dilutionFactor = Number(ev.target.value) || 1;
      if (state.latestAnalysis) renderAnalysisResult(true);
    });

    document.getElementById("btnSimulatePhoto").addEventListener("click", () => {
      stopCamera();
      createDemoTestImage();
    });

    // บันทึกประวัติ
    document.getElementById("btnSaveResult").addEventListener("click", () => {
      if (!state.latestAnalysis) return;
      const factor = state.dilutionFactor || 1;
      const finalPpb = state.latestAnalysis.ppb * factor;
      let finalStatus = state.latestAnalysis.status;
      if (finalStatus !== "unsure") {
        if (finalPpb < 5) finalStatus = "green";
        else if (finalPpb <= 10) finalStatus = "yellow";
        else finalStatus = "red";
      }
      const userNote = document.getElementById("sampleNoteInput").value.trim();
      const dilTag = factor > 1 ? `[เจือจาง ×${factor}] ` : "";
      state.history.push({
        t: state.latestAnalysis.t,
        ppb: Number(finalPpb.toFixed(1)),
        status: finalStatus,
        dE00: Number(state.latestAnalysis.dE00.toFixed(2)),
        lab: state.latestAnalysis.lab,
        note: (dilTag + userNote).trim(),
        isDemo: state.latestAnalysis.isDemo
      });
      saveLocal();
      renderHistoryTab();
      alert("💾 บันทึกผลลงประวัติแล้วครับ");
    });

    // ปุ่มเลือกแหล่งน้ำแบบกดไว
    document.querySelectorAll("#waterSourceChips .chip-btn").forEach((chip) => {
      chip.addEventListener("click", () => {
        document.querySelectorAll("#waterSourceChips .chip-btn").forEach((c) => c.classList.remove("active"));
        chip.classList.add("active");
        const input = document.getElementById("sampleNoteInput");
        const src = chip.getAttribute("data-source") || "";
        if (!input.value.trim()) {
          input.value = src;
        } else if (!input.value.includes(src)) {
          input.value = `${src} — ${input.value.trim()}`;
        }
      });
    });

    // คัดลอกผลส่ง LINE / SMS
    document.getElementById("btnCopyShare").addEventListener("click", async () => {
      if (!state.latestAnalysis) return;
      const factor = state.dilutionFactor || 1;
      const finalPpb = (state.latestAnalysis.ppb * factor).toFixed(1);
      const title = document.getElementById("resStatusTitle").textContent;
      const note = document.getElementById("sampleNoteInput").value.trim() || "ไม่ระบุจุดเก็บน้ำ";
      const demoTag = state.latestAnalysis.isDemo ? " (ข้อมูลจำลอง)" : "";
      const text =
        `💧 ผลคัดกรองสารหนูในน้ำเบื้องต้น${demoTag}\n` +
        `📍 แหล่งน้ำ: ${note}\n` +
        `📊 ผลตรวจ: ${title}\n` +
        `🔢 ค่าประมาณ: ${finalPpb} ppb (เกณฑ์ปลอดภัย ≤ 10 ppb)\n` +
        `⚠️ หมายเหตุ: เป็นการคัดกรองเบื้องต้น หากได้เหลือง/แดง ให้งดดื่มและส่งตรวจยืนยันห้องแล็บ (การต้มน้ำไม่ช่วยกำจัดสารหนู)`;
      try {
        await navigator.clipboard.writeText(text);
        alert("📋 คัดลอกข้อความผลตรวจแล้ว! นำไปวางส่งใน LINE ได้เลยครับ");
      } catch (_) {
        prompt("คัดลอกข้อความด้านล่างนี้เพื่อส่งต่อ:", text);
      }
    });

    // ตัวจับเวลา
    document.getElementById("timerPreset").addEventListener("change", (ev) => {
      if (state.timerRunning) return;
      state.timerSec = Number(ev.target.value);
      updateTimerDisplay();
    });
    document.getElementById("btnTimerToggle").addEventListener("click", () => {
      if (state.timerRunning) {
        clearInterval(state.timerId);
        state.timerRunning = false;
        document.getElementById("btnTimerToggle").textContent = "▶️ จับเวลาต่อ";
        return;
      }
      state.timerRunning = true;
      document.getElementById("btnTimerToggle").textContent = "⏸️ พักเวลา";
      state.timerId = setInterval(() => {
        if (state.timerSec > 0) {
          state.timerSec--;
          updateTimerDisplay();
        } else {
          clearInterval(state.timerId);
          state.timerRunning = false;
          document.getElementById("btnTimerToggle").textContent = "▶️ เริ่มจับเวลา";
          beepShort(880, 600);
          alert("⏱️ ครบเวลาแล้ว! นำแผ่นตรวจมาวางข้างกระดาษขาวแล้วส่องกล้องได้เลยครับ");
        }
      }, 1000);
    });
    document.getElementById("btnTimerReset").addEventListener("click", () => {
      clearInterval(state.timerId);
      state.timerRunning = false;
      state.timerSec = Number(document.getElementById("timerPreset").value);
      document.getElementById("btnTimerToggle").textContent = "▶️ เริ่มจับเวลา";
      updateTimerDisplay();
    });

    // สอบเทียบ
    document.getElementById("btnResetStarterCal").addEventListener("click", () => {
      state.calPoints = STARTER_CAL.map((p) => ({ ...p, reps: [] }));
      state.isCalibratedReal = false;
      rebuildCalModel();
      saveLocal();
      renderCalibrationTab();
    });

    // ส่งออก CSV & ล้างประวัติ
    document.getElementById("btnExportCsv").addEventListener("click", () => {
      if (state.history.length === 0) {
        alert("ยังไม่มีประวัติให้ส่งออก");
        return;
      }
      const rows = ["time,ppb,status,deltaE00,L,a,b,note,is_demo"];
      state.history.forEach((h) => {
        const safeNote = `"${String(h.note || "").replace(/"/g, '""')}"`;
        rows.push([h.t, h.ppb, h.status, h.dE00, h.lab.L.toFixed(1), h.lab.a.toFixed(1), h.lab.b.toFixed(1), safeNote, h.isDemo].join(","));
      });
      const blob = new Blob(["\uFEFF" + rows.join("\n")], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "arsenic-phone-history.csv";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });

    document.getElementById("btnClearHistory").addEventListener("click", () => {
      if (!confirm("ต้องการล้างประวัติทั้งหมดใช่หรือไม่?")) return;
      state.history = [];
      saveLocal();
      renderHistoryTab();
    });

    // พิมพ์การ์ดเทียบสีขาว-เทา-ดำ
    document.getElementById("btnPrintWhiteCard").addEventListener("click", () => {
      const w = window.open("", "_blank", "width=740,height=520");
      if (!w) {
        alert("เบราว์เซอร์บล็อกหน้าต่างพิมพ์ — คุณสามารถใช้กระดาษ A4 สีขาวด้านธรรมดาที่สะอาดวางข้างแผ่นทดสอบแทนได้ทันทีครับ");
        return;
      }
      w.document.write(`
        <!DOCTYPE html><html lang="th"><head><meta charset="UTF-8"><title>การ์ดอ้างอิงสีขาว</title>
        <style>body{font-family:sans-serif;text-align:center;padding:24px;}
        .card{display:inline-flex;border:2px solid #000;padding:16px;gap:16px;align-items:center;}
        .box{width:120px;height:120px;border:1px solid #333;}
        .white{background:#ffffff;} .gray{background:#808080;} .black{background:#111111;}
        .slot{border:2px dashed #555;display:flex;align-items:center;justify-content:center;font-size:12px;}</style></head>
        <body><h2>การ์ดชดเชยแสง (วางคู่แถบทดสอบสารหนู)</h2>
        <p>พิมพ์บนกระดาษขาวด้าน (ไม่เคลือบมัน) เพื่อลดแสงสะท้อน</p>
        <div class="card">
          <div><div class="box white"></div><div>ช่องขาว (White Ref)</div></div>
          <div><div class="box slot">วางแถบทดสอบตรงนี้</div><div>ช่องแถบสารหนู</div></div>
          <div><div class="box gray"></div><div>เทา 50%</div></div>
          <div><div class="box black"></div><div>ดำอ้างอิง</div></div>
        </div>
        <script>window.print();<\/script></body></html>
      `);
      w.document.close();
    });
  }

  function checkInAppBrowserAndRegisterSw() {
    const ua = navigator.userAgent || "";
    const inAppBox = document.getElementById("inAppBrowserAlert");
    if (/Line\/|FBAN|FBAV|Instagram/i.test(ua)) {
      inAppBox.textContent =
        "📱 คุณเปิดลิงก์นี้ผ่านแอปแชต (เช่น LINE) — หากกดเปิดกล้องสดไม่ได้ ให้แตะปุ่มเมนู (⋮ หรือ แชร์) แล้วเลือก 'เปิดใน Chrome / Safari' หรือกดปุ่ม '🖼️ ถ่ายรูปจากกล้อง' แทนได้เลยครับ";
      inAppBox.classList.remove("hidden");
    }

    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  // เริ่มต้นทำงาน
  loadLocal();
  rebuildCalModel();
  applyTheme();
  document.getElementById("roiSizeSelect").value = String(state.roiWhite.rRatio);
  updateTimerDisplay();
  renderCalibrationTab();
  renderHistoryTab();
  setupEvents();
  checkInAppBrowserAndRegisterSw();
})();
