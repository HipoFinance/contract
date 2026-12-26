import { beginCell, Cell } from '@ton/core'
import { formatCode } from '../scripts/showState'
import { makePalette } from '../wrappers/colors'

describe('showState code display', () => {
    const code = beginCell().storeUint(0xc0de, 16).storeRef(beginCell().storeUint(1, 8)).endCell()
    const library = beginCell().storeUint(2, 8).storeBuffer(code.hash()).endCell({ exotic: true })

    it('shows an ordinary code as its hash, in grey', () => {
        expect(formatCode(code, makePalette(false))).toBe(code.hash().toString('hex'))
        expect(formatCode(code, makePalette(true))).toBe(makePalette(true).grey(code.hash().toString('hex')))
    })

    it('shows a library code as the published code hash, in yellow', () => {
        expect(formatCode(library, makePalette(false))).toBe('library ' + code.hash().toString('hex'))
        expect(formatCode(library, makePalette(true))).toContain('\u001b[33m')
        expect(library.hash().toString('hex')).not.toBe(code.hash().toString('hex'))
    })

    it('marks a missing code in red', () => {
        expect(formatCode(undefined, makePalette(false))).toBe('(missing)')
        expect(formatCode(undefined as Cell | undefined, makePalette(true))).toContain('\u001b[31m')
    })
})
