/**
 * color-engine.js
 * เอนจินประมวลผลสีความเร็วสูงและความละเอียดสูงสำหรับตรวจสารหนูในน้ำด้วยกล้องมือถือ
 * - ตัดอ่านเฉพาะกรอบ ROI ขนาด 48x48 (ความเร็ว ~1-2 ms ต่อเฟรม ทำงานได้ ~10 fps แบบเรียลไทม์)
 * - Trimmed Mean 70% ตัดพิกเซลเงาและแสงสะท้อนบนแผ่นทดสอบ
 * - ชดเชยแสงด้วยแผ่นขาว (White Patch Normalization)
 * - คำนวณสี CIE L*a*b*, Chroma C*, Hue h° และ CIEDE2000 (ΔE00)
 * - ประมาณค่า ppb ด้วย Monotone Piecewise Cubic Hermite Interpolation (PCHIP)
 * - กรองค่าเฉลี่ยหลายเฟรมต่อเนื่องและตรวจจับความนิ่งอัตโนมัติ (FrameStabilizer)
 */
(function (global) {
  "use strict";

  const ROI_SAMPLE_RES = 48; // 48x48 = 2,304 พิกเซล/กรอบ
  const scratchCanvas = document.createElement("canvas");
  scratchCanvas.width = ROI_SAMPLE_RES;
  scratchCanvas.height = ROI_SAMPLE_RES;
  const scratchCtx = scratchCanvas.getContext("2d", { willReadFrequently: true });

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function srgbToLinear(c255) {
    const u = clamp(c255 / 255, 0, 1);
    return u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
  }

  function rgbToLab(r, g, b) {
    const R = srgbToLinear(r);
    const G = srgbToLinear(g);
    const B = srgbToLinear(b);

    // D65 sRGB -> CIE XYZ
    const X = 0.4124564 * R + 0.3575761 * G + 0.1804375 * B;
    const Y = 0.2126729 * R + 0.7151522 * G + 0.0721750 * B;
    const Z = 0.0193339 * R + 0.1191920 * G + 0.9503041 * B;

    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const fx = f(X / 0.95047);
    const fy = f(Y / 1.0);
    const fz = f(Z / 1.08883);

    const L = 116 * fy - 16;
    const a = 500 * (fx - fy);
    const bVal = 200 * (fy - fz);
    const C = Math.hypot(a, bVal);
    let h = (Math.atan2(bVal, a) * 180) / Math.PI;
    if (h < 0) h += 360;

    return { L, a, b: bVal, C, h };
  }

  function deltaE76(lab1, lab2) {
    return Math.hypot(lab1.L - lab2.L, lab1.a - lab2.a, lab1.b - lab2.b);
  }

  /**
   * คำนวณ CIEDE2000 (ΔE00) ตามมาตรฐาน Sharma, Wu & Dalal (2005)
   * แม่นยำต่อการรับรู้สายตาและแยกเฉดเหลือง-ส้ม-น้ำตาลของแถบสารหนูได้ดีกว่า CIE76
   */
  function deltaE2000(lab1, lab2) {
    const DEG2RAD = Math.PI / 180;
    const RAD2DEG = 180 / Math.PI;
    const POW25_7 = Math.pow(25, 7);

    const C1 = Math.hypot(lab1.a, lab1.b);
    const C2 = Math.hypot(lab2.a, lab2.b);
    const Cbar = 0.5 * (C1 + C2);
    const Cbar7 = Math.pow(Cbar, 7);
    const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + POW25_7)));

    const a1p = (1 + G) * lab1.a;
    const a2p = (1 + G) * lab2.a;
    const C1p = Math.hypot(a1p, lab1.b);
    const C2p = Math.hypot(a2p, lab2.b);

    const h1p = C1p === 0 ? 0 : ((Math.atan2(lab1.b, a1p) * RAD2DEG) + 360) % 360;
    const h2p = C2p === 0 ? 0 : ((Math.atan2(lab2.b, a2p) * RAD2DEG) + 360) % 360;

    const dLp = lab2.L - lab1.L;
    const dCp = C2p - C1p;

    let dhp = 0;
    if (C1p * C2p !== 0) {
      const diff = h2p - h1p;
      if (Math.abs(diff) <= 180) dhp = diff;
      else if (diff > 180) dhp = diff - 360;
      else dhp = diff + 360;
    }
    const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(0.5 * dhp * DEG2RAD);

    const Lbarp = 0.5 * (lab1.L + lab2.L);
    const Cbarp = 0.5 * (C1p + C2p);

    let hbarp = h1p + h2p;
    if (C1p * C2p !== 0) {
      if (Math.abs(h1p - h2p) <= 180) hbarp = 0.5 * (h1p + h2p);
      else if (h1p + h2p < 360) hbarp = 0.5 * (h1p + h2p + 360);
      else hbarp = 0.5 * (h1p + h2p - 360);
    }

    const T =
      1 -
      0.17 * Math.cos((hbarp - 30) * DEG2RAD) +
      0.24 * Math.cos(2 * hbarp * DEG2RAD) +
      0.32 * Math.cos((3 * hbarp + 6) * DEG2RAD) -
      0.20 * Math.cos((4 * hbarp - 63) * DEG2RAD);

    const dTheta = 30 * Math.exp(-Math.pow((hbarp - 275) / 25, 2));
    const Cbarp7 = Math.pow(Cbarp, 7);
    const RC = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + POW25_7));

    const Ldiff50Sq = Math.pow(Lbarp - 50, 2);
    const SL = 1 + (0.015 * Ldiff50Sq) / Math.sqrt(20 + Ldiff50Sq);
    const SC = 1 + 0.045 * Cbarp;
    const SH = 1 + 0.015 * Cbarp * T;
    const RT = -Math.sin(2 * dTheta * DEG2RAD) * RC;

    const termL = dLp / SL;
    const termC = dCp / SC;
    const termH = dHp / SH;

    return Math.sqrt(termL * termL + termC * termC + termH * termH + RT * termC * termH);
  }

  /**
   * อ่านพิกเซลเฉพาะกรอบ ROI โดยตรงจาก Video หรือ Canvas (เร็วมาก ไม่ก๊อปปี้ทั้งภาพ)
   * ตัดค่ามืดสุด 15% และสว่างสุด 15% ออก (Trimmed Mean)
   */
  function extractRoiStatsFromSource(sourceEl, srcW, srcH, roi) {
    const cx = roi.xRatio * srcW;
    const cy = roi.yRatio * srcH;
    const half = Math.max(8, roi.rRatio * Math.min(srcW, srcH));

    const sx = clamp(Math.round(cx - half), 0, Math.max(0, srcW - 2));
    const sy = clamp(Math.round(cy - half), 0, Math.max(0, srcH - 2));
    const sw = clamp(Math.round(half * 2), 2, srcW - sx);
    const sh = clamp(Math.round(half * 2), 2, srcH - sy);

    scratchCtx.clearRect(0, 0, ROI_SAMPLE_RES, ROI_SAMPLE_RES);
    scratchCtx.drawImage(sourceEl, sx, sy, sw, sh, 0, 0, ROI_SAMPLE_RES, ROI_SAMPLE_RES);

    const data = scratchCtx.getImageData(0, 0, ROI_SAMPLE_RES, ROI_SAMPLE_RES).data;
    const totalPixels = ROI_SAMPLE_RES * ROI_SAMPLE_RES;
    const packed = new Array(totalPixels);
    let clippedCount = 0;

    for (let i = 0, p = 0; i < totalPixels; i++, p += 4) {
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      if (r >= 253 || g >= 253 || b >= 253) clippedCount++;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      packed[i] = { r, g, b, lum };
    }

    packed.sort((a, b) => a.lum - b.lum);
    const cut = Math.floor(totalPixels * 0.15);
    const end = Math.max(cut + 1, totalPixels - cut);
    const keptCount = end - cut;

    let sr = 0, sg = 0, sb = 0, slum = 0;
    for (let i = cut; i < end; i++) {
      const px = packed[i];
      sr += px.r;
      sg += px.g;
      sb += px.b;
      slum += px.lum;
    }

    const lumMean = slum / keptCount;
    let varLum = 0;
    for (let i = cut; i < end; i++) {
      const diff = packed[i].lum - lumMean;
      varLum += diff * diff;
    }

    return {
      r: sr / keptCount,
      g: sg / keptCount,
      b: sb / keptCount,
      lumMean,
      lumSd: Math.sqrt(varLum / keptCount),
      clippedPct: (clippedCount / totalPixels) * 100
    };
  }

  /**
   * สร้างฟังก์ชัน Monotone Piecewise Cubic Hermite Interpolation (PCHIP)
   * เพื่อประมาณค่า ppb จาก ΔE00 อย่างลื่นไหลโดยไม่เกิดการแกว่งเกินจริง
   */
  function buildCalibrationModel(calPoints) {
    const sorted = calPoints.slice().sort((a, b) => a.ppb - b.ppb);
    const blank = sorted.find((p) => p.ppb === 0) || sorted[0];

    const points = sorted.map((p) => ({
      ppb: p.ppb,
      L: p.L,
      a: p.a,
      b: p.b,
      dE00: deltaE2000(blank, p),
      dE76: deltaE76(blank, p)
    }));

    // ตรวจสอบว่าจุดเรียงตัวแบบ ΔE00 เพิ่มขึ้นหรือไม่
    const clean = [points[0]];
    for (let i = 1; i < points.length; i++) {
      if (points[i].dE00 > clean[clean.length - 1].dE00 + 0.05) {
        clean.push(points[i]);
      }
    }

    const n = clean.length;
    const slopes = new Array(n).fill(0);
    if (n >= 2) {
      const h = [];
      const delta = [];
      for (let i = 0; i < n - 1; i++) {
        const dx = clean[i + 1].dE00 - clean[i].dE00;
        const dy = clean[i + 1].ppb - clean[i].ppb;
        h.push(dx);
        delta.push(dy / dx);
      }
      for (let i = 1; i < n - 1; i++) {
        if (delta[i - 1] * delta[i] > 0) {
          const w1 = 2 * h[i] + h[i - 1];
          const w2 = h[i] + 2 * h[i - 1];
          slopes[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i]);
        } else {
          slopes[i] = 0;
        }
      }
      slopes[0] = delta[0];
      slopes[n - 1] = delta[n - 2];
    }

    const isMonotonic = clean.length === points.length;

    return {
      blank,
      points,
      clean,
      slopes,
      isMonotonic,
      maxDE00: clean.length > 0 ? clean[clean.length - 1].dE00 : 0,
      maxPpb: clean.length > 0 ? clean[clean.length - 1].ppb : 50
    };
  }

  function evaluatePpbFromDe(model, dE00) {
    const pts = model.clean;

    if (pts.length < 2) {
      return { ppb: 0, inRange: false };
    }

    if (dE00 <= pts[0].dE00) {
      return { ppb: 0, inRange: true };
    }

    const last = pts[pts.length - 1];
    if (dE00 > last.dE00 * 1.15) {
      const prev = pts[pts.length - 2];
      const extSlope = (last.ppb - prev.ppb) / Math.max(0.2, last.dE00 - prev.dE00);
      const extra = last.ppb + (dE00 - last.dE00) * extSlope;
      return { ppb: Math.max(0, extra), inRange: false };
    }

    if (dE00 >= last.dE00) {
      const prev = pts[pts.length - 2];
      const extSlope = (last.ppb - prev.ppb) / Math.max(0.2, last.dE00 - prev.dE00);
      return { ppb: Math.max(0, last.ppb + (dE00 - last.dE00) * extSlope), inRange: true };
    }

    let i = 0;
    while (i < pts.length - 2 && dE00 > pts[i + 1].dE00) {
      i++;
    }
    const x0 = pts[i].dE00;
    const x1 = pts[i + 1].dE00;
    const y0 = pts[i].ppb;
    const y1 = pts[i + 1].ppb;
    const h = x1 - x0;
    const t = clamp((dE00 - x0) / h, 0, 1);
    const t2 = t * t;
    const t3 = t2 * t;

    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;

    const ppb = h00 * y0 + h10 * h * model.slopes[i] + h01 * y1 + h11 * h * model.slopes[i + 1];
    return { ppb: Math.max(0, ppb), inRange: true };
  }

  function evaluatePpb(model, sampleLab) {
    const dE00 = deltaE2000(model.blank, sampleLab);
    const dE76 = deltaE76(model.blank, sampleLab);
    const res = evaluatePpbFromDe(model, dE00);
    return { ppb: res.ppb, dE00, dE76, inRange: res.inRange };
  }

  /**
   * วิเคราะห์เฟรมภาพ 1 เฟรม (White ROI + Sample ROI)
   */
  function analyzeSourceFrame(sourceEl, srcW, srcH, roiWhite, roiSample, model) {
    const white = extractRoiStatsFromSource(sourceEl, srcW, srcH, roiWhite);
    const sample = extractRoiStatsFromSource(sourceEl, srcW, srcH, roiSample);

    const warnings = [];
    const maxW = Math.max(white.r, white.g, white.b);
    const minW = Math.min(white.r, white.g, white.b);

    if (white.clippedPct > 8 || maxW >= 252) {
      warnings.push("แสงจ้าเกินไป (Overexposed) ภาพขาวอิ่มตัว");
    }
    if (maxW < 70) {
      warnings.push("แสงมืดเกินไป (Underexposed) กรุณาเปิดแฟลชหรือเพิ่มแสง");
    }
    if (maxW - minW > 55) {
      warnings.push("กรอบขาวมีสีเพี้ยนสูง หรือไม่ได้วางบนกระดาษขาว");
    }
    if (sample.lumSd > 28) {
      warnings.push("แสงบนแถบทดสอบไม่สม่ำเสมอ (มีเงาพาดหรือแสงสะท้อน)");
    }

    // ชดเชยสมดุลสีขาว (White Patch Normalization อ้างอิง 240)
    const REF = 240;
    const kR = REF / Math.max(12, white.r);
    const kG = REF / Math.max(12, white.g);
    const kB = REF / Math.max(12, white.b);

    const corrR = clamp(sample.r * kR, 0, 255);
    const corrG = clamp(sample.g * kG, 0, 255);
    const corrB = clamp(sample.b * kB, 0, 255);

    const lab = rgbToLab(corrR, corrG, corrB);
    const est = evaluatePpb(model, lab);

    // ตรวจเช็กโทนสีว่าเป็นโทนเหลือง-ส้ม-น้ำตาลหรือไม่ (เมื่อสีเข้มขึ้นชัดเจน)
    if (est.dE00 > 8 && lab.b < model.blank.b - 5) {
      warnings.push("โทนสีติดน้ำเงิน/เทา ไม่ตรงเฉดเหลือง-น้ำตาลของชุดตรวจสารหนู");
    }

    const fatalLight = warnings.some((w) => w.includes("จ้าเกินไป") || w.includes("มืดเกินไป"));
    let status = "unsure";
    if (fatalLight || !est.inRange) {
      status = "unsure";
    } else if (est.ppb < 5) {
      status = "green";
    } else if (est.ppb <= 10) {
      status = "yellow";
    } else {
      status = "red";
    }

    return {
      ppb: est.ppb,
      dE00: est.dE00,
      dE76: est.dE76,
      inRange: est.inRange,
      status,
      lab,
      white,
      sample,
      corrRgb: { r: corrR, g: corrG, b: corrB },
      gains: { kR, kG, kB },
      warnings
    };
  }

  /**
   * ตัวกรองสัญญาณหลายเฟรมต่อเนื่อง (Sliding Window Temporal Averager + Auto-Lock)
   */
  class FrameStabilizer {
    constructor(windowSize) {
      this.windowSize = windowSize || 10;
      this.frames = [];
    }

    reset() {
      this.frames = [];
    }

    push(frameResult) {
      this.frames.push(frameResult);
      if (this.frames.length > this.windowSize) {
        this.frames.shift();
      }
      return this.getSummary();
    }

    getSummary() {
      const n = this.frames.length;
      if (n === 0) return null;
      const latest = this.frames[n - 1];
      if (n === 1) {
        return {
          ...latest,
          frameCount: 1,
          ppbSd: 0,
          stabilityPct: 15,
          isStable: false
        };
      }

      // คำนวณค่าเฉลี่ยแบบตัดค่าสุดโต่ง (ถ้ามี >= 5 เฟรม ตัด max/min อย่างละ 1 เฟรม)
      const sortedByDe = this.frames.slice().sort((a, b) => a.dE00 - b.dE00);
      const kept = n >= 5 ? sortedByDe.slice(1, n - 1) : sortedByDe;

      const avg = (getter) => kept.reduce((s, f) => s + getter(f), 0) / kept.length;
      const meanPpb = avg((f) => f.ppb);
      const meanDE00 = avg((f) => f.dE00);
      const meanDE76 = avg((f) => f.dE76);

      let ssPpb = 0;
      for (const f of kept) ssPpb += Math.pow(f.ppb - meanPpb, 2);
      const ppbSd = kept.length >= 2 ? Math.sqrt(ssPpb / (kept.length - 1)) : 0;

      const meanLab = {
        L: avg((f) => f.lab.L),
        a: avg((f) => f.lab.a),
        b: avg((f) => f.lab.b),
        C: avg((f) => f.lab.C),
        h: avg((f) => f.lab.h)
      };

      const hasFatalWarn = latest.warnings.some(
        (w) => w.includes("จ้าเกินไป") || w.includes("มืดเกินไป") || w.includes("สีเพี้ยน")
      );

      let status = "unsure";
      if (hasFatalWarn || !latest.inRange) status = "unsure";
      else if (meanPpb < 5) status = "green";
      else if (meanPpb <= 10) status = "yellow";
      else status = "red";

      // ความนิ่งคิดจากจำนวนเฟรมที่เก็บได้ + SD ของ ppb (ยิ่ง SD ต่ำ ยิ่งนิ่ง)
      const progress = Math.min(1, n / 8);
      const jitterPenalty = Math.min(1, ppbSd / 0.8);
      const stabilityPct = Math.round(clamp((progress * (1 - 0.6 * jitterPenalty)) * 100, 5, 100));
      const isStable = n >= 8 && ppbSd <= 0.35 && !hasFatalWarn;

      return {
        ...latest,
        ppb: meanPpb,
        dE00: meanDE00,
        dE76: meanDE76,
        lab: meanLab,
        status,
        frameCount: n,
        ppbSd,
        stabilityPct,
        isStable
      };
    }
  }

  global.ArsenicColorEngine = {
    rgbToLab,
    deltaE76,
    deltaE2000,
    buildCalibrationModel,
    evaluatePpb,
    evaluatePpbFromDe,
    analyzeSourceFrame,
    FrameStabilizer
  };
})(window);
