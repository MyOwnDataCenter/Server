export type WidgetType = 'weather' | 'notes' | 'clock' | 'links'
export type WeatherPlace = {name: string; lat: number; lon: number}
export type HomeWidget =
	| {id: string; type: 'weather'; wide?: true; place?: WeatherPlace}
	| {id: string; type: 'notes'; wide?: true; title?: string; text?: string}
	| {id: string; type: 'clock'; wide?: true; zones?: {zone: string; label?: string}[]}
	| {id: string; type: 'links'; wide?: true; title?: string; links?: {label?: string; url: string}[]}
export const WIDGET_TYPES: WidgetType[]
export const MAX_WIDGETS: number
export const NOTE_MAX: number
export const LINKS_MAX: number
export const ZONES_MAX: number
export function cleanHomeWidgets(value: unknown): {ok: true; value: HomeWidget[] | null} | {ok: false}
export function weatherWords(code: number | null | undefined, day?: boolean): {text: string; icon: 'sun' | 'moon' | 'cloud' | 'cloud-fog' | 'cloud-rain' | 'cloud-snow' | 'cloud-storm'}
export type ForecastDay = {date: string; code: number | null; high: number | null; low: number | null; rain: number | null}
export type Forecast = {temp: number | null; feels: number | null; code: number | null; day: boolean; wind: number | null; humidity: number | null; timezone: string | null; days: ForecastDay[]}
export function readForecast(json: unknown): Forecast | null
export function readPlaces(json: unknown): WeatherPlace[]
export function forecastUrl(lat: number, lon: number): string
export function placesUrl(q: string): string
export const RADAR_URL: string
export const RADAR_ZOOMS: [number, number]
export const MAP_ZOOMS: [number, number]
export function readRadar(json: unknown): {host: string; frames: {time: number; path: string}[]} | null
export function tileAt(z: unknown, x: unknown, y: unknown, zooms: [number, number]): {z: number; x: number; y: number} | null
export function radarTileUrl(host: string, path: string, at: {z: number; x: number; y: number}): string
export function mapTileUrl(style: 'dark' | 'light', at: {z: number; x: number; y: number}): string
