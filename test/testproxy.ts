// Test proxy (in-process): SOCKS5 and HTTP CONNECT, simulating auth and dropped connections
import net from 'node:net'


export interface TestProxy {
  port: number
  connections: number
  /** Drops every proxied connection (simulates a lost connection) */
  dropAll(): void
  close(): Promise<void>
}

/** SOCKS5 or HTTP CONNECT proxy; with auth, accepts only that user and password */
export function startProxy(type: 'socks5' | 'http', auth?: { user: string; password: string }): Promise<TestProxy> {
  const live = new Set<net.Socket>()
  let connections = 0
  const pipe = (client: net.Socket, host: string, port: number, ok: () => void, fail: () => void) => {
    const up = net.connect({ host, port })
    up.once('connect', () => {
      connections++
      live.add(client)
      live.add(up)
      ok()
      client.pipe(up).pipe(client)
    })
    up.on('error', () => {
      fail()
      client.destroy()
    })
    client.on('error', () => up.destroy())
    client.on('close', () => up.destroy())
    up.on('close', () => client.destroy())
  }
  const server = net.createServer((client) => {
    client.on('error', () => undefined)
    let buf = Buffer.alloc(0)
    let stage = 0
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d])
      if (type === 'http') {
        const i = buf.indexOf('\r\n\r\n')
        if (i < 0) return
        client.off('data', onData)
        const head = buf.subarray(0, i).toString('latin1').split('\r\n')
        const m = /^CONNECT (\S+):(\d+) HTTP/.exec(head[0])
        const authLine = head.find((l) => /^proxy-authorization:/i.test(l))
        const want = auth ? 'Basic ' + Buffer.from(`${auth.user}:${auth.password}`).toString('base64') : ''
        if (!m) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        if (auth && authLine?.split(': ')[1] !== want) return void client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
        pipe(client, m[1].replace(/^\[|\]$/g, ''), Number(m[2]), () => client.write('HTTP/1.1 200 Connection established\r\n\r\n'), () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
        return
      }
      if (stage === 0) {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return
        const methods = [...buf.subarray(2, 2 + buf[1])]
        buf = buf.subarray(2 + buf[1])
        if (auth) {
          if (!methods.includes(2)) return void client.end(Buffer.from([5, 0xff]))
          client.write(Buffer.from([5, 2]))
          stage = 1
        } else {
          client.write(Buffer.from([5, 0]))
          stage = 2
        }
      }
      if (stage === 1) {
        if (buf.length < 2) return
        const ul = buf[1]
        if (buf.length < 3 + ul) return
        const pl = buf[2 + ul]
        if (buf.length < 3 + ul + pl) return
        const u = buf.subarray(2, 2 + ul).toString()
        const p = buf.subarray(3 + ul, 3 + ul + pl).toString()
        buf = buf.subarray(3 + ul + pl)
        if (u !== auth!.user || p !== auth!.password) return void client.end(Buffer.from([1, 1]))
        client.write(Buffer.from([1, 0]))
        stage = 2
      }
      if (stage === 2) {
        if (buf.length < 5) return
        const atyp = buf[3]
        const len = atyp === 1 ? 4 : atyp === 4 ? 16 : 1 + buf[4]
        if (buf.length < 4 + len + 2) return
        const host = atyp === 1 ? [...buf.subarray(4, 8)].join('.') : atyp === 3 ? buf.subarray(5, 5 + buf[4]).toString() : '::1'
        const port = buf.readUInt16BE(4 + len)
        client.off('data', onData)
        stage = 3
        const reply = (rep: number) => Buffer.from([5, rep, 0, 1, 0, 0, 0, 0, 0, 0])
        pipe(client, host, port, () => client.write(reply(0)), () => client.end(reply(5)))
      }
    }
    client.on('data', onData)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        get connections() {
          return connections
        },
        dropAll() {
          for (const s of live) s.destroy()
          live.clear()
        },
        close: () => new Promise<void>((r) => {
          for (const s of live) s.destroy()
          server.close(() => r())
        }),
      })
    })
  })
}

