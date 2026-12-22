// The snow's flakes (Snow.tsx draws them): how many for a screen, where one starts, how it falls.

export type Flake = {x: number; y: number; r: number; speed: number; drift: number; phase: number; alpha: number}

export const flakeCount = (width: number, height: number) => Math.max(18, Math.min(110, Math.round((width * height) / 15000)))

export function makeFlake(width: number, height: number, rand: () => number = Math.random, top = false): Flake {
	const r = 0.8 + rand() * 2.4
	return {
		x: rand() * width,
		y: top ? -r * 2 : rand() * height,
		r,
		// Bigger flakes are nearer: a little faster and brighter.
		speed: 12 + r * 9 + rand() * 8,
		drift: 6 + rand() * 14,
		phase: rand() * Math.PI * 2,
		alpha: 0.3 + (r / 3.2) * 0.55,
	}
}

/** Move a flake on by dt seconds; one that falls out of sight starts again at the top. */
export function stepFlake(f: Flake, dt: number, t: number, width: number, height: number, rand: () => number = Math.random): Flake {
	const y = f.y + f.speed * dt
	if (y - f.r > height) return makeFlake(width, height, rand, true)
	let x = f.x + Math.sin(t * 0.6 + f.phase) * f.drift * dt
	if (x < -5) x = width + 5
	else if (x > width + 5) x = -5
	return {...f, x, y}
}
