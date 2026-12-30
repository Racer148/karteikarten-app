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
export const BoxIcon = icon(18, 17, 1.7, "M1.5 8h15v7.5h-15zM3.5 4.7h11M5.5 1.5h7M7 11.5h4");
export const MixIcon = icon(
  20,
  18,
  1.9,
  "M1.5 4H4c4.5 0 6 10 10.5 10h3.5M1.5 14H4c1.7 0 3-1.4 4-3.2M10.6 7.1C11.6 5.3 12.8 4 14.5 4H18M15.5 1.5L18 4l-2.5 2.5M15.5 11.5L18 14l-2.5 2.5",
);
export const ChevronIcon = icon(10, 14, 1.8, "M3 2l5 5-5 5");
export const SettingsIcon = icon(
  18,
  18,
  1.7,
  "M2.5 5.5h7M14 5.5h1.5M2.5 12.5H4M8.5 12.5h7M13.8 5.5a2.1 2.1 0 11-4.2 0 2.1 2.1 0 014.2 0M8.3 12.5a2.1 2.1 0 11-4.2 0 2.1 2.1 0 014.2 0",
);
