// today CRM: живые рисунки карточек «Поддержать проект» («сделай анимации на рисунках»).
// Рисуются на странице (SVG), поэтому двигаются: шестерёнка крутится, солнце светит над волнами, в рюмке плещется.
// Движение — только transform и opacity; при «уменьшить движение» в системе всё стоит (src/donate.css).
// В разделе «Поддержать проект» рисунок стоит и оживает при наведении на карточку сбора
const GEAR =
  'M130.05,206.11c-1.34,0-2.69,0-4,0L94,224a104.61,104.61,0,0,1-34.11-19.2l-.12-36c-.71-1.12-1.38-2.25-2-3.41L25.9,147.24a99.15,99.15,0,0,1,0-38.46l31.84-18.1c.65-1.15,1.32-2.29,2-3.41l.16-36A104.58,104.58,0,0,1,94,32l32,17.89c1.34,0,2.69,0,4,0L162,32a104.61,104.61,0,0,1,34.11,19.2l.12,36c.71,1.12,1.38,2.25,2,3.41l31.85,18.14a99.15,99.15,0,0,1,0,38.46l-31.84,18.1c-.65,1.15-1.32,2.29-2,3.41l-.16,36A104.58,104.58,0,0,1,162,224Z';

export default function DonateArt({ kind }) {
  if (kind === 'project')
    // наша шестерёнка из меню «Настройки» (src/icons.jsx), крупно и вращается
    return (
      <svg className="donate-art-svg" viewBox="0 0 64 64" aria-hidden="true">
        <g className="donate-gear">
          <g transform="translate(32 32) scale(0.2) translate(-128 -128)">
            <path d={GEAR} fill="none" stroke="currentColor" strokeWidth="14" strokeLinejoin="round" />
          </g>
          <rect x="26.5" y="26.5" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.8" />
        </g>
      </svg>
    );
  if (kind === 'vacation')
    return (
      <svg className="donate-art-svg" viewBox="0 0 64 64" aria-hidden="true">
        <g className="donate-sun-rays" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
          {[0, 45, 90, 135, 180, 225, 270, 315].map(a => (
            <path key={a} d="M32 6v6" transform={`rotate(${a} 32 26)`} />
          ))}
        </g>
        <circle className="donate-sun" cx="32" cy="26" r="9" fill="currentColor" />
        <g className="donate-waves" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
          <path d="M-8 44c4-3 8-3 12 0s8 3 12 0 8-3 12 0 8 3 12 0 8-3 12 0 8 3 12 0 8-3 12 0" />
          <path d="M-8 53c4-3 8-3 12 0s8 3 12 0 8-3 12 0 8 3 12 0 8-3 12 0 8 3 12 0 8-3 12 0" />
        </g>
      </svg>
    );
  // рюмка: внутри плещется, со дна поднимаются пузырьки
  return (
    <svg className="donate-art-svg" viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <clipPath id="donate-glass">
          <path d="M19 12h26l-4 40H23z" />
        </clipPath>
      </defs>
      <g clipPath="url(#donate-glass)">
        <path className="donate-liquid" d="M8 30q6-4 12 0t12 0 12 0 12 0 12 0V60H8z" fill="currentColor" />
        <circle className="donate-bubble" cx="28" cy="48" r="1.6" fill="currentColor" />
        <circle className="donate-bubble is-late" cx="36" cy="50" r="1.2" fill="currentColor" />
      </g>
      <path d="M19 12h26l-4 40H23z" fill="none" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" />
    </svg>
  );
}
