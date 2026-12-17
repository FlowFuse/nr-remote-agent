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

const REQUEST_TIMEOUT = 30000

async function getJSON (path) {
    const response = await ffGet(joinURL(getDeviceAPIUrl(), path), {
        headers: { Authorization: `Bearer ${settings.get('credentials')?.token}` },
        headersTimeout: REQUEST_TIMEOUT,
        bodyTimeout: REQUEST_TIMEOUT
    })
    if (response.statusCode >= 400) {
        // undici does not throw on error status codes. Drain the body so the connection is released.
        await response.body.dump()
        throw new Error(`Request for ${path} failed with status ${response.statusCode}`)
    }
    return response.body.json()
}

async function getDeviceSnapshot () {
    return getJSON('live/snapshot')
}
async function getDeviceSettings () {
    return getJSON('live/settings')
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
