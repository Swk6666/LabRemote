// 换行符：文本框里一律是 \n，保存时按原文件还原

const EOL = /\r\n|\r|\n/g

export function toLf(raw: string): string {
  return raw.replace(EOL, '\n')
}

/** 界面上显示的换行说明；LF 不用说 */
export function eolLabel(raw: string): string | null {
  const kinds = new Set(raw.match(EOL) ?? [])
  if (kinds.size > 1) return '混合换行'
  return kinds.has('\r\n') ? 'CRLF' : kinds.has('\r') ? 'CR' : null
}

/**
 * 把编辑后的内容（\n 换行）还原成原文件的换行方式。
 * 没动过的行保留它原来的换行符（混合换行的文件也不会被顺手统一），新加的行用文件里最常见的那种。
 */
export function restoreEol(raw: string, edited: string): string {
  const eols: string[] = raw.match(EOL) ?? []
  const count = new Map<string, number>()
  for (const e of eols) count.set(e, (count.get(e) ?? 0) + 1)
  const main = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '\n'
  if (count.size <= 1) return main === '\n' ? edited : edited.replace(/\n/g, main)

  const before = raw.split(EOL)
  const after = edited.split('\n')
  const limit = Math.min(before.length, after.length)
  let head = 0
  while (head < limit && before[head] === after[head]) head++
  let tail = 0
  while (tail < limit - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++
  let out = ''
  for (let i = 0; i < after.length; i++) {
    out += after[i]
    if (i === after.length - 1) break
    // 行数没变时逐行对应；变了的话开头和结尾没动过的部分仍能对上
    const j = before.length === after.length || i < head ? i : i >= after.length - tail ? before.length - (after.length - i) : -1
    out += eols[j] ?? main
  }
  return out
}
