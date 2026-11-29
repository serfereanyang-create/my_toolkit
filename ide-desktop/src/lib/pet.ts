export type PetSettings = {
  visible: boolean;
  scale: number;
  opacity: number;
  right: number;
  bottom: number;
};

export type PetObstacle = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

export const PET_STORAGE_KEY = 'yoycode.pet.v1';
export const PET_FRONTEND_ENABLED = false;

export const DEFAULT_PET_SETTINGS: PetSettings = {
  visible: false,
  scale: 1,
  opacity: 0.96,
  right: 24,
  bottom: 24,
};

export function clampPetScale(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_PET_SETTINGS.scale;
  return Math.min(1.35, Math.max(0.75, Math.round(parsed * 100) / 100));
}

export function clampPetOpacity(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_PET_SETTINGS.opacity;
  return Math.min(1, Math.max(0.55, Math.round(parsed * 100) / 100));
}

export function clampPetOffset(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 24;
  return Math.min(10000, Math.max(12, Math.round(parsed)));
}

export function clampPetPosition(
  right: number,
  bottom: number,
  viewportWidth: number,
  viewportHeight: number,
  petWidth: number,
  petHeight: number,
  margin = 12,
): Pick<PetSettings, 'right' | 'bottom'> {
  const maxRight = Math.max(margin, viewportWidth - petWidth - margin);
  const maxBottom = Math.max(margin, viewportHeight - petHeight - margin);
  return {
    right: Math.min(maxRight, Math.max(margin, Math.round(right))),
    bottom: Math.min(maxBottom, Math.max(margin, Math.round(bottom))),
  };
}

export function normalizePetSettings(value: unknown): PetSettings {
  if (!value || typeof value !== 'object') return { ...DEFAULT_PET_SETTINGS };
  const input = value as Record<string, unknown>;
  return {
    visible: input.visible !== false,
    scale: clampPetScale(input.scale),
    opacity: clampPetOpacity(input.opacity),
    right: clampPetOffset(input.right),
    bottom: clampPetOffset(input.bottom),
  };
}

function overlaps(position: Pick<PetSettings, 'right' | 'bottom'>, viewportWidth: number, viewportHeight: number, width: number, height: number, obstacle: PetObstacle, gap: number): boolean {
  const left = viewportWidth - position.right - width;
  const top = viewportHeight - position.bottom - height;
  return left < obstacle.right + gap && left + width > obstacle.left - gap && top < obstacle.bottom + gap && top + height > obstacle.top - gap;
}

function overlapArea(position: Pick<PetSettings, 'right' | 'bottom'>, viewportWidth: number, viewportHeight: number, width: number, height: number, obstacle: PetObstacle): number {
  const left = viewportWidth - position.right - width;
  const top = viewportHeight - position.bottom - height;
  return Math.max(0, Math.min(left + width, obstacle.right) - Math.max(left, obstacle.left)) * Math.max(0, Math.min(top + height, obstacle.bottom) - Math.max(top, obstacle.top));
}

export function petPositionOutsideInput(position: Pick<PetSettings, 'right' | 'bottom'>, viewportWidth: number, viewportHeight: number, width: number, height: number, obstacle?: PetObstacle | PetObstacle[]): Pick<PetSettings, 'right' | 'bottom'> {
  const base = clampPetPosition(position.right, position.bottom, viewportWidth, viewportHeight, width, height);
  const obstacles = (Array.isArray(obstacle) ? obstacle : obstacle ? [obstacle] : []).filter(item => item.right > item.left && item.bottom > item.top);
  if (!obstacles.some(item => overlaps(base, viewportWidth, viewportHeight, width, height, item, 8))) return base;

  const touching = obstacles.filter(item => overlaps(base, viewportWidth, viewportHeight, width, height, item, 8));
  const candidates = [base];
  for (const item of touching) {
    candidates.push(
      { right: base.right, bottom: viewportHeight - item.top + 12 },
      { right: base.right, bottom: viewportHeight - item.bottom - height - 12 },
      { right: viewportWidth - item.left + 12, bottom: base.bottom },
      { right: viewportWidth - item.right - width - 12, bottom: base.bottom },
    );
  }

  const clamped = candidates.map(candidate => clampPetPosition(candidate.right, candidate.bottom, viewportWidth, viewportHeight, width, height));
  const safe = clamped.filter(candidate => obstacles.every(item => !overlaps(candidate, viewportWidth, viewportHeight, width, height, item, 8)));
  if (safe.length > 0) {
    return safe.sort((left, right) => {
      const leftDistance = Math.hypot(left.right - base.right, left.bottom - base.bottom);
      const rightDistance = Math.hypot(right.right - base.right, right.bottom - base.bottom);
      return leftDistance - rightDistance;
    })[0];
  }

  return clamped.sort((left, right) => {
    const leftPenalty = obstacles.reduce((sum, item) => sum + overlapArea(left, viewportWidth, viewportHeight, width, height, item), 0);
    const rightPenalty = obstacles.reduce((sum, item) => sum + overlapArea(right, viewportWidth, viewportHeight, width, height, item), 0);
    if (leftPenalty !== rightPenalty) return leftPenalty - rightPenalty;
    return Math.hypot(left.right - base.right, left.bottom - base.bottom) - Math.hypot(right.right - base.right, right.bottom - base.bottom);
  })[0];
}

export function readPetSettings(storage?: Pick<Storage, 'getItem'>): PetSettings {
  try {
    const raw = storage?.getItem(PET_STORAGE_KEY);
    return raw ? normalizePetSettings(JSON.parse(raw)) : { ...DEFAULT_PET_SETTINGS };
  } catch {
    return { ...DEFAULT_PET_SETTINGS };
  }
}

export function writePetSettings(settings: PetSettings, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage?.setItem(PET_STORAGE_KEY, JSON.stringify(normalizePetSettings(settings)));
  } catch {
    // Persistence is best effort; the in-memory widget remains usable.
  }
}
