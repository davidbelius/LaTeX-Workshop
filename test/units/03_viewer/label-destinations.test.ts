import * as path from 'path'
import { parseLabelDestinations } from '../../../src/preview/viewer/label-destinations'
import { assert } from '../utils'

describe(path.basename(__filename).split('.')[0] + ':', () => {
    it('maps source labels to hyperref destinations', () => {
        assert.deepStrictEqual(parseLabelDestinations([
            '\\newlabel{eq:energy}{{3.9}{6}{Energy identity}{equation.21}{}}',
            '\\newlabel{fig:density}{{2}{14}{A nested {caption}}{figure.caption.4}{}}'
        ].join('\n')), [
            { label: 'eq:energy', number: '3.9', destination: 'equation.21' },
            { label: 'fig:density', number: '2', destination: 'figure.caption.4' }
        ])
    })

    it('ignores cleveref helpers and labels without PDF destinations', () => {
        assert.deepStrictEqual(parseLabelDestinations([
            '\\newlabel{eq:energy@cref}{{[equation][9][]3.9}{[1][6][]6}}',
            '\\newlabel{plain}{{1}{1}}'
        ].join('\n')), [])
    })
})
