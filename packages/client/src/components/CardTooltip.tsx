import { createPortal } from 'react-dom';
import GameCard, { CARD_WIDTH, cardInfo } from './cards/GameCard.js';

interface CardTooltipProps {
  cardId: string;
  x: number;
  y: number;
}

/** Hover preview: the full painted card, kept on screen. */
export default function CardTooltip({ cardId, x, y }: CardTooltipProps) {
  const info = cardInfo(cardId);
  if (!info) return null;
  // World cards carry both immediate and persistent rules text, so render them
  // at lg for comfortable reading without clipping.
  const size = info.kind === 'world' ? 'lg' : 'md';
  const w = CARD_WIDTH[size];
  const h = w * 1.4;
  const margin = 10;
  let left = x + 18;
  let top = y - h / 2;
  if (left + w > window.innerWidth - margin) left = x - w - 18;
  if (left < margin) left = margin;
  if (top < margin) top = margin;
  if (top + h > window.innerHeight - margin) top = window.innerHeight - h - margin;

  return createPortal(
    <div className="card-tooltip" style={{ position: 'fixed', left, top, zIndex: 1100, pointerEvents: 'none' }}>
      <GameCard cardId={cardId} size={size} />
    </div>,
    document.body,
  );
}
