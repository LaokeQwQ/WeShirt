import test from 'node:test'
import assert from 'node:assert/strict'
import { encode } from 'uqr'
import jsQR from 'jsqr'
import { renderQrToCanvas } from '../frontend/src/qrCanvas.js'

function parseHexColor(hex) {
  const clean = String(hex).replace(/^#/, '')
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
    255,
  ]
}

function createPixelCanvas() {
  const canvas = {
    width: 0,
    height: 0,
    pixels: null,
    getContext(type) {
      if (type !== '2d') return null
      return {
        fillStyle: '#000000',
        fillRect(x, y, w, h) {
          if (!canvas.pixels || canvas.pixels.length !== canvas.width * canvas.height * 4) {
            canvas.pixels = new Uint8ClampedArray(canvas.width * canvas.height * 4)
          }
          const [r, g, b, a] = parseHexColor(this.fillStyle)
          const x0 = Math.max(0, Math.floor(x))
          const y0 = Math.max(0, Math.floor(y))
          const x1 = Math.min(canvas.width, Math.floor(x + w))
          const y1 = Math.min(canvas.height, Math.floor(y + h))
          for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
              const off = (py * canvas.width + px) * 4
              canvas.pixels[off] = r
              canvas.pixels[off + 1] = g
              canvas.pixels[off + 2] = b
              canvas.pixels[off + 3] = a
            }
          }
        },
      }
    },
  }
  return canvas
}

test('renderQrToCanvas renders scannable QR codes that round-trip through jsQR', () => {
  const samples = [
    'https://weshirt.example.com/#/social?invite=abc123XYZ_0987654321',
    'https://weshirt.example.com/invite/token-中文-测试?building=b1',
    'weshirt:friend:short',
  ]
  for (const value of samples) {
    const canvas = createPixelCanvas()
    const result = renderQrToCanvas(canvas, value, encode, {
      width: 224,
      margin: 4,
      ecc: 'M',
      dark: '#071321',
      light: '#ffffff',
    })
    assert.equal(result.width, 224)
    assert.equal(canvas.width, 224)
    assert.equal(canvas.height, 224)
    const decoded = jsQR(canvas.pixels, canvas.width, canvas.height)
    assert.ok(decoded, `expected QR code to decode for ${value}`)
    assert.equal(decoded.data, value)
  }
})

test('renderQrToCanvas clamps canvas dimensions to [120, 400] and rejects invalid inputs', () => {
  const smallCanvas = createPixelCanvas()
  assert.equal(renderQrToCanvas(smallCanvas, 'hello', encode, { width: 40 }).width, 120)

  const largeCanvas = createPixelCanvas()
  assert.equal(renderQrToCanvas(largeCanvas, 'hello', encode, { width: 999 }).width, 400)

  assert.throws(() => renderQrToCanvas(createPixelCanvas(), '', encode), /empty_qr_text/)
  assert.throws(() => renderQrToCanvas(createPixelCanvas(), 'hello', null), /invalid_qr_encoder/)
  assert.throws(() => renderQrToCanvas({ getContext: () => null }, 'hello', encode), /canvas_2d_unavailable/)
})
