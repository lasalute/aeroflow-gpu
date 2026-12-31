/* ==========================================================================
   AeroFlow GPU · 障碍物几何与气动边界法线生成器 (obstacles.js)
   包含：
   - 真实数学公式生成的 NACA 2412 经典非对称机翼（可实时旋转攻角 AoA）
   - 经典卡门涡街圆柱
   - 流线型超跑 / 赛车侧面剪影
   - 自由手绘墙体与橡皮擦
   - 自动提取障碍物表面法线，供 CPU 对真实压强积分算出升力 Lift 与阻力 Drag！
   ========================================================================== */

(function (global) {
  "use strict";

  class ObstacleField {
    constructor(simW, simH) {
      this.canvas = document.createElement("canvas");
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
      this.simW = simW;
      this.simH = simH;
      this.canvas.width = simW;
      this.canvas.height = simH;
      this.boundaryNormals = [];
      this.lastPoint = null;
      this.clear();
    }

    resize(simW, simH) {
      if (this.simW === simW && this.simH === simH) return;
      // 保留手绘内容缩放迁移
      const prev = document.createElement("canvas");
      prev.width = this.simW;
      prev.height = this.simH;
      prev.getContext("2d").drawImage(this.canvas, 0, 0);

      this.simW = simW;
      this.simH = simH;
      this.canvas.width = simW;
      this.canvas.height = simH;
      this.ctx.clearRect(0, 0, simW, simH);
      this.ctx.drawImage(prev, 0, 0, simW, simH);
      this.extractBoundaryNormals();
    }

    clear() {
      this.ctx.clearRect(0, 0, this.simW, this.simH);
      this.boundaryNormals = [];
    }

    setPreset(name, aoaDeg = 8) {
      const ctx = this.ctx;
      const w = this.simW;
      const h = this.simH;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = "#ffffff";

      if (name === "airfoil") {
        // 经典 NACA 2412 弯度翼型：m=0.02（2% 弯度），p=0.4（40% 弦长处最弯），t=0.12（12% 厚度）
        const chord = w * 0.25;
        const cx = w * 0.31;
        const cy = h * 0.50;
        const m = 0.02;
        const p = 0.4;
        const t = 0.12;
        const steps = 48;

        const upper = [];
        const lower = [];
        for (let i = 0; i <= steps; i++) {
          // 余弦分布让前缘采样更密集圆润
          const beta = (i / steps) * Math.PI;
          const x = 0.5 * (1 - Math.cos(beta));
          const yt =
            5 *
            t *
            (0.2969 * Math.sqrt(x) -
              0.126 * x -
              0.3516 * x * x +
              0.2843 * x * x * x -
              0.1015 * x * x * x * x);
          let yc = 0;
          let dyc = 0;
          if (x < p) {
            yc = (m / (p * p)) * (2 * p * x - x * x);
            dyc = ((2 * m) / (p * p)) * (p - x);
          } else {
            yc = (m / ((1 - p) * (1 - p))) * (1 - 2 * p + 2 * p * x - x * x);
            dyc = ((2 * m) / ((1 - p) * (1 - p))) * (p - x);
          }
          const theta = Math.atan(dyc);
          upper.push({ x: (x - 0.35) * chord - yt * chord * Math.sin(theta), y: -(yc + yt * Math.cos(theta)) * chord });
          lower.push({ x: (x - 0.35) * chord + yt * chord * Math.sin(theta), y: -(yc - yt * Math.cos(theta)) * chord });
        }

        ctx.save();
        ctx.translate(cx, cy);
        // 屏幕坐标 y 向下，所以正攻角（机头抬头迎风）对应正角度旋转
        ctx.rotate((aoaDeg * Math.PI) / 180);
        ctx.beginPath();
        ctx.moveTo(upper[0].x, upper[0].y);
        for (let i = 1; i < upper.length; i++) ctx.lineTo(upper[i].x, upper[i].y);
        for (let i = lower.length - 1; i >= 0; i--) ctx.lineTo(lower[i].x, lower[i].y);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      } else if (name === "cylinder") {
        const cx = w * 0.27;
        const cy = h * 0.50;
        const r = Math.min(w, h) * 0.115;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fill();
      } else if (name === "car") {
        //  sleek 超跑/F1 空气动力学侧面轮廓
        const len = w * 0.29;
        const ht = len * 0.30;
        const ox = w * 0.20;
        const oy = h * 0.60;

        ctx.beginPath();
        // 平整底盘与前唇
        ctx.moveTo(ox, oy);
        ctx.lineTo(ox + len * 0.96, oy);
        // 尾部扩散器与尾翼
        ctx.lineTo(ox + len, oy - ht * 0.38);
        ctx.lineTo(ox + len * 0.94, oy - ht * 0.55);
        ctx.lineTo(ox + len * 0.98, oy - ht * 0.92);
        ctx.lineTo(ox + len * 0.86, oy - ht * 0.88);
        ctx.lineTo(ox + len * 0.85, oy - ht * 0.58);
        // 快背车顶与流线座舱
        ctx.bezierCurveTo(
          ox + len * 0.72, oy - ht * 0.98,
          ox + len * 0.48, oy - ht * 1.12,
          ox + len * 0.32, oy - ht * 0.68
        );
        // 超低车头与前盖
        ctx.bezierCurveTo(
          ox + len * 0.20, oy - ht * 0.42,
          ox + len * 0.05, oy - ht * 0.32,
          ox, oy - ht * 0.12
        );
        ctx.closePath();
        ctx.fill();
      }

      this.extractBoundaryNormals();
    }

    beginStroke(normX, normY) {
      this.lastPoint = { x: normX * this.simW, y: normY * this.simH };
    }

    endStroke() {
      this.lastPoint = null;
    }

    paint(normX, normY, radiusCells = 5.5, erase = false) {
      const ctx = this.ctx;
      const x = normX * this.simW;
      const y = normY * this.simH;

      ctx.save();
      ctx.globalCompositeOperation = erase ? "destination-out" : "source-over";
      ctx.strokeStyle = "#ffffff";
      ctx.fillStyle = "#ffffff";
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = radiusCells * 2;

      if (this.lastPoint) {
        ctx.beginPath();
        ctx.moveTo(this.lastPoint.x, this.lastPoint.y);
        ctx.lineTo(x, y);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(x, y, radiusCells, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      this.lastPoint = { x, y };
      this.extractBoundaryNormals();
    }

    // 扫描障碍物边界像素，提取指向流体的外法线（坐标系已翻转匹配 WebGL 的 y 向上）
    extractBoundaryNormals() {
      const w = this.simW;
      const h = this.simH;
      const data = this.ctx.getImageData(0, 0, w, h).data;
      const isSolid = (cx, cy) => {
        if (cx < 0 || cy < 0 || cx >= w || cy >= h) return false;
        return data[(cy * w + cx) * 4] > 127;
      };

      const normals = [];
      for (let cy = 1; cy < h - 1; cy++) {
        for (let cx = 1; cx < w - 1; cx++) {
          if (!isSolid(cx, cy)) continue;
          const l = isSolid(cx - 1, cy) ? 0 : 1;
          const r = isSolid(cx + 1, cy) ? 0 : 1;
          const u = isSolid(cx, cy - 1) ? 0 : 1; // Canvas 顶部，对应 WebGL +y
          const d = isSolid(cx, cy + 1) ? 0 : 1; // Canvas 底部，对应 WebGL -y
          if (l + r + u + d === 0) continue;

          let nx = r - l;
          let ny = u - d; // WebGL 坐标：向上为正
          const len = Math.hypot(nx, ny);
          if (len > 0) {
            nx /= len;
            ny /= len;
            normals.push({
              x: cx,
              y: h - 1 - cy, // 翻转到 WebGL y-up readPixels 索引
              nx,
              ny
            });
          }
        }
      }
      this.boundaryNormals = normals;
    }
  }

  global.AeroObstacles = { ObstacleField };
})(window);
