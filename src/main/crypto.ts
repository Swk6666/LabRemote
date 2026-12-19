// 同步/导出用的加密：scrypt 派生密钥 + AES-256-GCM
import { randomBytes, scrypt, createCipheriv, createDecipheriv } from 'node:crypto'
import { hostname } from 'node:os'

export interface SyncBundle {
  app: 'lab-remote'
  format: 1
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  iv: string
  tag: string
  data: string
  /** 明文保存，方便不解密就能判断哪边更新 */
  updatedAt: number
  device: string
}

const TEXT_PREFIX = 'LABREMOTE1:'

function deriveKey(password: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N, r, p, maxmem: 256 * N * r }, (err, key) =>
      err ? reject(err) : resolve(key)
    )
  })
}

export async function encryptBundle(plain: string, password: string, updatedAt: number): Promise<SyncBundle> {
  if (!password) throw new Error('同步密码不能为空')
  const N = 1 << 15
  const r = 8
  const p = 1
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = await deriveKey(password, salt, N, r, p)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return {
    app: 'lab-remote',
    format: 1,
    kdf: { name: 'scrypt', N, r, p, salt: salt.toString('base64') },
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
    updatedAt,
    device: hostname()
  }
}

export async function decryptBundle(bundle: SyncBundle, password: string): Promise<string> {
  if (bundle?.app !== 'lab-remote' || bundle.format !== 1) throw new Error('不是有效的 LabRemote 配置文件')
  const { N, r, p, salt } = bundle.kdf
  const key = await deriveKey(password, Buffer.from(salt, 'base64'), N, r, p)
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(bundle.iv, 'base64'))
  decipher.setAuthTag(Buffer.from(bundle.tag, 'base64'))
  try {
    return Buffer.concat([decipher.update(Buffer.from(bundle.data, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('同步密码错误，或配置文件已损坏')
  }
}

export function bundleToText(bundle: SyncBundle): string {
  return TEXT_PREFIX + Buffer.from(JSON.stringify(bundle), 'utf8').toString('base64')
}

export function textToBundle(text: string): SyncBundle {
  const t = text.trim().replace(/\s+/g, '')
  if (!t.startsWith(TEXT_PREFIX)) throw new Error(`配置码应以 ${TEXT_PREFIX} 开头`)
  try {
    return JSON.parse(Buffer.from(t.slice(TEXT_PREFIX.length), 'base64').toString('utf8'))
  } catch {
    throw new Error('配置码不完整，请确认复制了全部内容')
  }
}
