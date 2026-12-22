/** Line icons in the text colour; decorative, the button around them has the name. */

const icon = (width: number, height: number, stroke: number, path: string) => () => (
  <svg
    viewBox={`0 0 ${width} ${height}`}
    width={width}
    height={height}
    fill="none"
    stroke="currentColor"
    stroke-width={stroke}
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d={path} />
  </svg>
);

export const CloseIcon = icon(16, 16, 2, "M2 2l12 12M14 2L2 14");
export const BackIcon = icon(11, 18, 2.2, "M9 2L2 9l7 7");
export const UndoIcon = icon(19, 18, 1.9, "M6 2L2 6l4 4M2.5 6H12a5 5 0 010 10H7");
export const CheckIcon = icon(17, 15, 2.4, "M2 8l4.5 5L15 2");
export const CrossIcon = icon(15, 15, 2.4, "M2.5 2.5l10 10M12.5 2.5l-10 10");
export const ChevronIcon = icon(10, 14, 1.8, "M3 2l5 5-5 5");
export const SettingsIcon = icon(
  18,
  18,
  1.7,
  "M2.5 5.5h7M14 5.5h1.5M2.5 12.5H4M8.5 12.5h7M13.8 5.5a2.1 2.1 0 11-4.2 0 2.1 2.1 0 014.2 0M8.3 12.5a2.1 2.1 0 11-4.2 0 2.1 2.1 0 014.2 0",
);
