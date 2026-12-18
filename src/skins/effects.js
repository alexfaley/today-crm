// today CRM: эффекты скинов. Код эффектов — наш; скин только включает их и задаёт параметры.
// Холст поверх интерфейса не ловит щелчки, пиксели холста не читаются (правило про Safari). Эффекты выключены
// при системной настройке «уменьшить движение» и стоят, пока вкладка скрыта.
let canvas = null,
  frame = 0,
  particles = [];

const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function drawShape(ctx, p) {
  const { shape, size: s } = p;
  ctx.fillStyle = p.color;
  ctx.strokeStyle = p.color;
  if (shape === 'dot' || shape === 'snow') {
    ctx.globalAlpha = p.alpha;
    if (shape === 'snow') {
      ctx.lineWidth = Math.max(1, s / 7);
      for (let i = 0; i < 3; i++) {
        const a = (Math.PI / 3) * i + p.turn;
        ctx.beginPath();
        ctx.moveTo(p.x - (Math.cos(a) * s) / 2, p.y - (Math.sin(a) * s) / 2);
        ctx.lineTo(p.x + (Math.cos(a) * s) / 2, p.y + (Math.sin(a) * s) / 2);
        ctx.stroke();
      }
    } else {
      ctx.beginPath();
      ctx.arc(p.x, p.y, s / 2, 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }
  ctx.save();
  ctx.translate(p.x, p.y);
  ctx.rotate(p.turn);
  ctx.globalAlpha = p.alpha;
  if (shape === 'heart') {
    ctx.beginPath();
    ctx.moveTo(0, s * 0.35);
    ctx.bezierCurveTo(-s * 0.6, -s * 0.1, -s * 0.3, -s * 0.6, 0, -s * 0.25);
    ctx.bezierCurveTo(s * 0.3, -s * 0.6, s * 0.6, -s * 0.1, 0, s * 0.35);
    ctx.fill();
  } else if (shape === 'bill') {
    ctx.fillRect(-s / 2, -s / 4, s, s / 2);
    // кружок в середине купюры — вырезан, без своего цвета
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath();
    ctx.arc(0, 0, s / 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalCompositeOperation = 'source-over';
  } else if (shape === 'star') {
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const r = i % 2 ? s / 6 : s / 2,
        a = (Math.PI / 4) * i;
      ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function spawn(effect, w, h, anywhere) {
  return {
    effect,
    shape: effect.shape,
    color: effect.colors[Math.floor(Math.random() * effect.colors.length)],
    size: effect.size * (0.6 + Math.random() * 0.6),
    x: Math.random() * w,
    y: anywhere ? Math.random() * h : -effect.size * 2,
    vy: effect.speed * (0.5 + Math.random()) * 0.9,
    sway: Math.random() * Math.PI * 2,
    turn: Math.random() * Math.PI,
    spin: (Math.random() - 0.5) * 0.02,
    alpha: effect.type === 'sparkle' ? 0 : 0.55 + Math.random() * 0.4,
    life: Math.random() * Math.PI * 2,
  };
}

export function startEffects(effects) {
  stopEffects();
  if (!effects?.length || reduced()) return;
  canvas = document.createElement('canvas');
  canvas.className = 'skin-effects';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  const size = () => {
    const ratio = window.devicePixelRatio || 1;
    canvas.width = innerWidth * ratio;
    canvas.height = innerHeight * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  };
  size();
  window.addEventListener('resize', size);
  canvas.cleanup = () => window.removeEventListener('resize', size);
  particles = effects.flatMap(effect =>
    Array.from({ length: effect.count }, () => spawn(effect, innerWidth, innerHeight, true)),
  );
  const tick = () => {
    frame = requestAnimationFrame(tick);
    if (document.hidden) return;
    const w = innerWidth,
      h = innerHeight;
    ctx.clearRect(0, 0, w, h);
    for (const p of particles) {
      if (p.effect.type === 'fall') {
        p.sway += 0.01;
        p.y += p.vy;
        p.x += Math.sin(p.sway) * 0.4 + p.effect.wind * 0.6;
        p.turn += p.spin;
        if (p.y > h + p.size * 2) Object.assign(p, spawn(p.effect, w, h, false));
        if (p.x > w + 20) p.x = -20;
        if (p.x < -20) p.x = w + 20;
      } else {
        p.life += 0.02 * p.effect.speed;
        p.alpha = Math.max(0, Math.sin(p.life)) * 0.9;
        if (p.alpha === 0 && Math.random() < 0.02) {
          p.x = Math.random() * w;
          p.y = Math.random() * h;
        }
      }
      drawShape(ctx, p);
    }
  };
  frame = requestAnimationFrame(tick);
}

export function stopEffects() {
  cancelAnimationFrame(frame);
  particles = [];
  if (canvas) {
    canvas.cleanup?.();
    canvas.remove();
    canvas = null;
  }
}
