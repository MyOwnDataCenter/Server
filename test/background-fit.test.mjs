import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'

import {backgroundFitClass, backgroundFitOf, nextWallLayers, tileBackgroundSize, wallLayerBackgroundSize} from '../web/src/backgroundFit.ts'

test('an unknown picture fit is Fit, and the others name their own class', () => {
	assert.equal(backgroundFitOf(undefined), 'fit')
	assert.equal(backgroundFitOf('cover'), 'fit')
	assert.equal(backgroundFitOf('letterbox'), 'letterbox')
	assert.equal(backgroundFitClass(null), '')
	assert.equal(backgroundFitClass('fit'), '')
	assert.equal(backgroundFitClass('stretch'), 'bg-stretch')
	assert.equal(backgroundFitClass('letterbox'), 'bg-letterbox')
	assert.equal(backgroundFitClass('tile'), 'bg-tile')
	assert.equal(backgroundFitClass('center'), 'bg-center')
	assert.equal(tileBackgroundSize({width: 200, height: 140}, {width: 1920, height: 1080}), 'auto')
	assert.equal(tileBackgroundSize({width: 0, height: 100}, {width: 1920, height: 1080}), 'auto')
	assert.equal(tileBackgroundSize({width: 4335, height: 2990}, {width: 1920, height: 1080}), '783px 540px')
	assert.match(readFileSync(new URL('../web/src/ui.tsx', import.meta.url), 'utf8'), /tileBackgroundSize\(/)
	assert.match(readFileSync(new URL('../web/src/desktop/Desktop.tsx', import.meta.url), 'utf8'), /wallLayerBackgroundSize\(/)
})

test('each desktop wall layer keeps its own tile size through a crossfade', () => {
	const screen = {width: 1920, height: 1080}
	const first = nextWallLayers([], '/a.jpg', {width: 4335, height: 2990})
	assert.deepEqual(first, [{url: '/a.jpg', size: {width: 4335, height: 2990}}])
	assert.equal(wallLayerBackgroundSize('bg-tile', first[0].size, screen), '783px 540px')

	const second = nextWallLayers(first, '/b.jpg', undefined)
	assert.equal(second.length, 2)
	assert.deepEqual(second[0], {url: '/a.jpg', size: {width: 4335, height: 2990}})
	assert.deepEqual(second[1], {url: '/b.jpg', size: undefined})
	assert.equal(wallLayerBackgroundSize('bg-tile', second[0].size, screen), '783px 540px')
	assert.equal(wallLayerBackgroundSize('bg-tile', second[1].size, screen), undefined)

	const third = nextWallLayers(first, '/c.jpg', {width: 200, height: 140})
	assert.equal(wallLayerBackgroundSize('bg-tile', third[0].size, screen), '783px 540px')
	assert.equal(wallLayerBackgroundSize('bg-tile', third[1].size, screen), 'auto')

	const desk = readFileSync(new URL('../web/src/desktop/Desktop.tsx', import.meta.url), 'utf8')
	assert.match(desk, /nextWallLayers\(/)
	assert.match(desk, /wallLayerBackgroundSize\(/)
	assert.doesNotMatch(desk, /const \[picture, setPicture\]/)
})

test('Appearance offers the picture fit, and both walls use it', () => {
	const appearance = readFileSync(new URL('../web/src/desktop/Personalize.tsx', import.meta.url), 'utf8')
	const backdrop = readFileSync(new URL('../web/src/ui.tsx', import.meta.url), 'utf8')
	const desk = readFileSync(new URL('../web/src/desktop/Desktop.tsx', import.meta.url), 'utf8')
	const css = readFileSync(new URL('../web/src/styles.css', import.meta.url), 'utf8')
	assert.match(appearance, /label="Picture fit"/)
	assert.match(appearance, /BACKGROUND_FIT_LABEL/)
	assert.match(backdrop, /backgroundFitClass\(prefs\.backgroundFit\)/)
	assert.match(desk, /backgroundFitClass\(prefs\.backgroundFit\)/)
	assert.match(css, /\.backdrop \.wall\.bg-letterbox[\s\S]*background-size:\s*contain/)
	assert.match(css, /\.wall-layer\.bg-stretch[\s\S]*background-size:\s*100% 100%/)
	assert.match(css, /\.backdrop \.wall\.bg-tile[\s\S]*background-repeat:\s*repeat/)
	assert.match(css, /\.wall-layer\.bg-center[\s\S]*background-size:\s*auto/)
})

test('after the fade only the picture on top stays', async () => {
	const {settledWallLayers} = await import('../web/src/backgroundFit.ts')
	const one = [{url: 'b'}]
	assert.equal(settledWallLayers(one), one, 'nothing to drop: the same layers')
	assert.deepEqual(settledWallLayers([{url: 'a'}, {url: 'b', size: {width: 10, height: 10}}]), [{url: 'b', size: {width: 10, height: 10}}])
})
