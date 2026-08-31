import * as path from 'path'
import { pathToFileURL } from 'url'
import { assert } from '../utils'

type Region = { left: number, top: number, right: number, bottom: number }
type Point = { x: number, y: number, fallback: boolean }
type Viewport = {
    width: number,
    height: number,
    convertToViewportPoint(x: number, y: number): [number, number]
}
type PreviewModule = {
    clampDestinationPreviewZoom(zoom: number): number,
    frameFigureRegion(region: Region, destination: Point, viewport: Viewport, captionBottom?: number): Region,
    getDefaultPreviewZoom(kind: 'equation' | 'figure' | 'section' | 'bibliography' | 'generic'): number,
    getDestinationPoint(destination: [unknown, { name?: string }, ...Array<number | null>], viewport: Viewport): Point,
    getFigureCaptionBottom(
        textContent: { items: Array<{ str?: string, transform?: number[], width?: number, height?: number }> },
        viewport: Viewport,
        region: Region
    ): number | undefined,
    getFigureRegion(
        operatorList: { fnArray: number[], argsArray: unknown[][] },
        viewport: Viewport,
        destination: Point,
        operators: { save: number, restore: number, transform: number, paintImageXObject: number, paintInlineImageXObject: number, constructPath: number }
    ): Region | undefined,
    getPageTextRegion(
        textContent: { items: Array<{ str?: string, transform?: number[], width?: number, height?: number }> },
        viewport: Viewport
    ): Region | undefined,
    getPreviewTargetKind(destination: string | [unknown, { name?: string }, ...Array<number | null>]): string
}

describe(path.basename(__filename).split('.')[0] + ':', () => {
    let preview: PreviewModule

    before(async () => {
        const moduleUrl = pathToFileURL(path.resolve(__dirname, '../../../viewer/components/destination-preview-geometry.js')).href
        const dynamicImport = new Function('moduleUrl', 'return import(moduleUrl)') as (url: string) => Promise<PreviewModule>
        preview = await dynamicImport(moduleUrl)
    })

    const viewport = {
        width: 600,
        height: 800,
        convertToViewportPoint: (x: number, y: number): [number, number] => [x, 800 - y]
    }

    it('converts XYZ destinations to viewport coordinates', () => {
        assert.deepStrictEqual(preview.getDestinationPoint([{}, { name: 'XYZ' }, 120, 650, null], viewport), {
            x: 120,
            y: 150,
            fallback: false
        })
    })

    it('uses the centre of FitR destination rectangles', () => {
        assert.deepStrictEqual(preview.getDestinationPoint([{}, { name: 'FitR' }, 100, 200, 300, 400], viewport), {
            x: 200,
            y: 500,
            fallback: false
        })
    })

    it('falls back to the top of destinations without coordinates', () => {
        assert.deepStrictEqual(preview.getDestinationPoint([{}, { name: 'Fit' }], viewport), {
            x: 300,
            y: 0,
            fallback: true
        })
    })

    it('steps and bounds preview zoom', () => {
        assert.strictEqual(preview.clampDestinationPreviewZoom(0.1), 0.5)
        assert.strictEqual(preview.clampDestinationPreviewZoom(1.13), 1.25)
        assert.strictEqual(preview.clampDestinationPreviewZoom(5), 3)
    })

    it('classifies semantic hyperref destinations', () => {
        assert.strictEqual(preview.getPreviewTargetKind('equation.2.3'), 'equation')
        assert.strictEqual(preview.getPreviewTargetKind('figure.77'), 'figure')
        assert.strictEqual(preview.getPreviewTargetKind('subsection.4.2'), 'section')
        assert.strictEqual(preview.getPreviewTargetKind('cite.knuth1984'), 'bibliography')
        assert.strictEqual(preview.getPreviewTargetKind([{}, { name: 'XYZ' }, 20, 30, null]), 'generic')
        assert.strictEqual(preview.getDefaultPreviewZoom('bibliography'), 1.75)
    })

    it('measures page text through equation numbers', () => {
        assert.deepStrictEqual(preview.getPageTextRegion({ items: [
            {},
            { transform: [1, 0, 0, 1, 80, 500], width: 220, height: 12 },
            { transform: [1, 0, 0, 1, 500, 500], width: 20, height: 12 }
        ] }, viewport), { left: 80, top: 288, right: 520, bottom: 300 })
    })

    it('recovers painted figure geometry', () => {
        assert.deepStrictEqual(preview.getFigureRegion({
            fnArray: [10, 12, 85, 11],
            argsArray: [[], [200, 0, 0, 100, 50, 500], [], []]
        }, viewport, { x: 300, y: 320, fallback: false }, {
            save: 10,
            restore: 11,
            transform: 12,
            paintImageXObject: 85,
            paintInlineImageXObject: 86,
            constructPath: 91
        }), {
            left: 50,
            top: 200,
            right: 250,
            bottom: 300
        })
    })

    it('frames through contiguous figure caption lines without excessive trailing space', () => {
        const region = { left: 70, top: 330, right: 440, bottom: 402 }
        const captionBottom = preview.getFigureCaptionBottom({ items: [
            { str: '(b) solution', transform: [1, 0, 0, 1, 80, 300], width: 60, height: 10 },
            { str: 'Fig. 2', transform: [1, 0, 0, 1, 80, 267], width: 30, height: 10 }
        ] }, viewport, region)
        assert.strictEqual(captionBottom, 545)
        assert.strictEqual(preview.frameFigureRegion(
            region,
            { x: 72, y: 329, fallback: false },
            viewport,
            captionBottom
        ).bottom, 545)
    })
})
