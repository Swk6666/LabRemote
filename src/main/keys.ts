// SSH 密钥：生成 / 导入
import { utils } from 'ssh2'
import { hostname, userInfo } from 'node:os'
import { promises as fs } from 'node:fs'
import { newId, type SshKeyInfo } from '../shared/types'
import { store, type SshKeyFull } from './store'

function info(k: SshKeyFull): SshKeyInfo {
  return { id: k.id, name: k.name, type: k.type, publicKey: k.publicKey, createdAt: k.createdAt, hasPassphrase: !!k.passphrase }
}

export function generateKey(name: string): SshKeyInfo {
  const comment = `labremote-${userInfo().username}@${hostname()}`
  const pair = utils.generateKeyPairSync('ed25519', { comment })
  const key: SshKeyFull = {
    id: newId(),
    name: name || 'LabRemote 密钥',
    type: 'ssh-ed25519',
    privateKey: pair.private,
    publicKey: pair.public.trim(),
    createdAt: Date.now()
  }
  store.addKey(key)
  return info(key)
}

export function importKeyText(name: string, privateKey: string, passphrase?: string): SshKeyInfo {
  const parsed = utils.parseKey(privateKey, passphrase || undefined)
  if (parsed instanceof Error) {
    if (/encrypted|passphrase|bad decrypt/i.test(parsed.message)) throw new Error('私钥已加密：请填写正确的私钥密码')
    throw new Error(`无法解析私钥：${parsed.message}`)
  }
  const k = Array.isArray(parsed) ? parsed[0] : parsed
  if (!k.isPrivateKey()) throw new Error('这是公钥，请选择私钥文件（不带 .pub 的那个）')
  const pub = `${k.type} ${k.getPublicSSH().toString('base64')}${k.comment ? ' ' + k.comment : ''}`
  const key: SshKeyFull = {
    id: newId(),
    name: name || k.comment || '导入的密钥',
    type: k.type,
    privateKey,
    passphrase: passphrase || undefined,
    publicKey: pub,
    createdAt: Date.now()
  }
  store.addKey(key)
  return info(key)
}

export async function importKeyFile(path: string, passphrase?: string): Promise<SshKeyInfo> {
  const text = await fs.readFile(path, 'utf8')
  const base = path.split(/[\\/]/).pop() ?? '导入的密钥'
  return importKeyText(base, text, passphrase)
}
