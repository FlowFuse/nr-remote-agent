const undici = require('undici')
const settings = require('./settings')

function joinURL (base, path) {
    if (base.endsWith('/')) {
        base = base.slice(0, -1)
    }
    if (!path.startsWith('/')) {
        path = '/' + path
    }
    return base + path
}

async function ffGet (url, opts) {
    opts = {
        ...opts,
        method: 'GET'
    }
    opts.headers = {
        ...opts.headers,
        'User-Agent': 'FlowFuse Remote Agent'
    }
    return undici.request(
        joinURL(settings.get('forgeURL'), url),
        opts
    )
}

async function ffPost (url, payload, opts) {
    opts = {
        ...opts,
        method: 'POST',
        body: JSON.stringify(payload)
    }
    opts.headers = {
        ...opts.headers,
        'Content-Type': 'application/json',
        'User-Agent': 'FlowFuse Remote Agent'
    }
    return undici.request(
        joinURL(settings.get('forgeURL'), url),
        opts
    )
}

function getDeviceAPIUrl () {
    return `/api/v1/devices/${settings.get('deviceId')}`
}

async function getDeviceSnapshot () {
    const url = joinURL(getDeviceAPIUrl(), 'live/snapshot')
    const response = await ffGet(url, {
        headers: { Authorization: `Bearer ${settings.get('credentials')?.token}` },
        timeout: { request: 30000 }
    })
    return response.body.json()
}
async function getDeviceSettings () {
    const url = joinURL(getDeviceAPIUrl(), 'live/settings')
    const response = await ffGet(url, {
        headers: { Authorization: `Bearer ${settings.get('credentials')?.token}` },
        timeout: { request: 30000 }
    })
    return response.body.json()
}

// async getSnapshot () {
//     return await this.client.get('live/snapshot', { timeout: { request: 30000 } }).json()
// }

// async getSettings () {
//     try {
//         return await this.client.get('live/settings').json()
//     } catch (err) {
//         warn(`Problem getting settings: ${err.toString()}`)
//         debug(err)
//     }
// }
module.exports = {
    ffGet,
    ffPost,
    getDeviceSnapshot,
    getDeviceSettings
}
