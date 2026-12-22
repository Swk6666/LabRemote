// 文本文件的编码识别与还原：能原样还原出每个字节的才允许编辑，避免保存时把看不懂的字节写坏
import type { TextEncodingName } from '../shared/types'

const BOM_UTF8 = Buffer.from([0xef, 0xbb, 0xbf])
const BOM_UTF16LE = Buffer.from([0xff, 0xfe])
const BOM_UTF16BE = Buffer.from([0xfe, 0xff])

/** GBK 双字节反查表：字符 -> 两个字节（第一次用到时由系统自带的解码器生成） */
let gbkTable: Map<string, number> | null = null
function gbk(): Map<string, number> {
  if (gbkTable) return gbkTable
  const t = new Map<string, number>()
  const dec = new TextDecoder('gbk')
  for (let hi = 0x81; hi <= 0xfe; hi++) {
    for (let lo = 0x40; lo <= 0xfe; lo++) {
      if (lo === 0x7f) continue
      const ch = dec.decode(Uint8Array.of(hi, lo))
      // 没有对应字符的位置会解出替换符，或者替换符加一个 ASCII 字符
      if (ch.length === 1 && ch !== '\ufffd' && !t.has(ch)) t.set(ch, (hi << 8) | lo)
    }
  }
  gbkTable = t
  return t
}

function encodeGbk(text: string): Buffer {
  const t = gbk()
  const out = Buffer.allocUnsafe(text.length * 2)
  let n = 0
  let line = 1
  for (const ch of text) {
    const code = ch.codePointAt(0)!
    if (code < 0x80) {
      if (code === 0x0a) line++
      out[n++] = code
      continue
    }
    const v = t.get(ch)
    if (v === undefined) throw new Error(`第 ${line} 行的字符「${ch}」不在 GBK 编码里，没有保存。请删掉它，或者先把文件转成 UTF-8`)
    out[n++] = v >> 8
    out[n++] = v & 0xff
  }
  return out.subarray(0, n)
}

export function encodeText(text: string, encoding: TextEncodingName): Buffer {
  switch (encoding) {
    case 'utf8':
      return Buffer.from(text, 'utf8')
    case 'utf8-bom':
      return Buffer.concat([BOM_UTF8, Buffer.from(text, 'utf8')])
    case 'utf16le':
      return Buffer.concat([BOM_UTF16LE, Buffer.from(text, 'utf16le')])
    case 'utf16be':
      return Buffer.concat([BOM_UTF16BE, Buffer.from(text, 'utf16le').swap16()])
    case 'gbk':
      return encodeGbk(text)
    default:
      throw new Error('没认出这个文件的编码，不能保存')
  }
}

function decodeAs(raw: Buffer, encoding: TextEncodingName): string {
  switch (encoding) {
    case 'utf8':
      return raw.toString('utf8')
    case 'utf8-bom':
      return raw.subarray(3).toString('utf8')
    case 'utf16le':
      return raw.subarray(2).toString('utf16le')
    case 'utf16be':
      // 先复制一份再交换字节，不改动原始内容；长度是奇数时多出来的那个字节留给下面的核对去发现
      return Buffer.from(raw.subarray(2, raw.length - (raw.length % 2))).swap16().toString('utf16le')
    case 'gbk':
      return new TextDecoder('gbk').decode(raw)
  }
}

/** encoding 为 null：认不出来，text 只供查看 */
export function decodeText(raw: Buffer): { text: string; encoding: TextEncodingName | null } {
  const candidates: TextEncodingName[] = raw.subarray(0, 3).equals(BOM_UTF8)
    ? ['utf8-bom']
    : raw.subarray(0, 2).equals(BOM_UTF16LE)
      ? ['utf16le']
      : raw.subarray(0, 2).equals(BOM_UTF16BE)
        ? ['utf16be']
        : ['utf8', 'gbk']
  for (const encoding of candidates) {
    const text = decodeAs(raw, encoding)
    try {
      if (encodeText(text, encoding).equals(raw)) return { text, encoding }
    } catch {
      /* 有这种编码表示不了的字符：不是它 */
    }
  }
  return { text: raw.toString('utf8'), encoding: null }
}
