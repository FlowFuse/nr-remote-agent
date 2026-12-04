const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const fsSync = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { ffPost, getDeviceSnapshot, getDeviceSettings } = require('./httpClient')
const { LogHandler } = require('./log/LogHandler')
const { MqttAgentClient } = require('./mqttClient')
const settings = require('./settings')

/**
 * Compare two values, treating null and undefined as equivalent.
 * @returns {boolean} true if the values are different
 */
function isDifferent (a, b) {
    return (a ?? null) !== (b ?? null)
}

const RESTART_AVAILABLE = process.execve !== undefined

class Agent {
    constructor (RED) {
        this.RED = RED
        this.settingsDir = path.join(this.RED.settings.userDir, '.flowfuse-remote-agent')

        // Work out our state.
        // 1. 'unconfigured' no configuration; the user hasn't connected us yet
        // 2. 'disconnected' - configured but not connected
        // 3. 'connected' - configured and connected
        this.state = 'unconfigured'

        this.refreshState()

        if (!this.deviceId) {
            this.state = 'unconfigured'
            RED.comms.publish('flowfuse-remote-agent/state', { state: 'unconfigured' }, true)
        } else {
            this.state = 'disconnected'
            RED.comms.publish('flowfuse-remote-agent/state', { state: 'disconnected' }, true)
            this.start()
        }
        this.logHandler = new LogHandler(RED, this)
        this.version = require('../../package.json').version

        this.deployInProgress = false
    }

    refreshState () {
        // Refresh state from settings. This happens in two cases:
        // - after initial registration
        // - on load
        this.deviceId = settings.get('deviceId')
        this.teamId = settings.get('team')?.id
        this.currentProject = settings.get('project')
        this.currentApplication = settings.get('application')
        this.currentMode = settings.get('mode') || 'developer'
        this.currentOwnerType = this.currentApplication ? 'application' : this.currentProject ? 'project' : null
        this.currentState = 'running'
        this.targetState = settings.get('targetState') || 'running'
        this.licensed = settings.get('licensed') || false

        // forgeUrl is prepended by the httpClient module, so we don't need to store it here
        this.auditUrl = `/logging/device/${this.deviceId}/audit`
        this.currentSettings = this.loadSettings()
        this.currentSnapshot = this.loadSnapshot()

        const env = Object.assign({}, this.currentSnapshot?.env, this.currentSettings?.env)
        // Apply env vars in the current snapshot
        // env is an object of key-value pairs of env variables to set in the Node-RED process. We need to merge these into the current process.env
        for (const [key, value] of Object.entries(env)) {
            process.env[key] = value
        }
    }

    async start () {
        this.startTime = Date.now()
        // Start the agent's main worker to keep the connection to the server
        this.mqttClient = new MqttAgentClient(this.RED, this)
        this.mqttClient.connect()
    }

    getState () {
        const state = {
            ownerType: this.currentOwnerType,
            project: this.currentProject || null,
            application: this.currentApplication?.id || null,
            snapshot: this.currentSnapshot?.id || null,
            settings: this.currentSettings?.hash || null,
            state: this.currentState,
            mode: this.currentMode,
            targetState: this.targetState,
            health: {
                uptime: Math.floor((Date.now() - this.startTime) / 1000),
                snapshotRestartCount: this.launcher?.restartCount || 0
            },
            agentVersion: this.version,
            licensed: this.licensed,
            nodejsVersion: process.version,
            nodeRedVersion: this.RED.version()
        }

        return state
    }

    async handleUpdateCommand (command) {
        this.debug('Handle Update Command')
        this.debug(JSON.stringify(command))
        let updateRequired = false
        if (isDifferent(command.ownerType, this.currentOwnerType)) {
            this.debug(` - ownerType mismatch ${command.ownerType} !== ${this.currentOwnerType}`)
        }
        if (isDifferent(command.application, this.currentApplication?.id)) {
            this.debug(` - application mismatch ${command.application} !== ${this.currentApplication?.id}`)
        }
        if (isDifferent(command.project, this.currentProject?.id)) {
            this.debug(` - project mismatch ${command.project} !== ${this.currentProject?.id}`)
        }
        if (isDifferent(command.snapshot, this.currentSnapshot?.id)) {
            this.debug(` - snapshot mismatch ${command.snapshot} !== ${this.currentSnapshot?.id}`)
            updateRequired = true
        }
        if (isDifferent(command.mode, this.currentMode)) {
            this.debug(` - mode mismatch ${command.mode} !== ${this.currentMode}`)
            settings.set('mode', command.mode)
            this.currentMode = command.mode
        }
        if (isDifferent(command.licensed, this.licensed)) {
            this.debug(` - licensed mismatch ${command.licensed} !== ${this.licensed}`)
            settings.set('licensed', command.licensed)
            this.licensed = command.licensed
        }
        if (isDifferent(command.settings, this.currentSettings?.hash)) {
            this.debug(` - settings mismatch ${command.settings} !== ${this.currentSettings?.hash}`)
            updateRequired = true
        }
        // if (command.snapshot) {
        //     settings.set('snapshot', command.snapshot)
        //     this.currentSnapshot = command.snapshot
        // }
        if (updateRequired) {
            const deviceSnapshot = await getDeviceSnapshot()
            const deviceSettings = await getDeviceSettings()
            await this.saveSettings(deviceSettings)
            await this.saveSnapshot(deviceSnapshot)
            const NR = this.loadNodeREDModule()
            if (NR) {
                this.deployInProgress = true
                this.debug('Reloading Node-RED flows')
                const flows = {
                    flows: deviceSnapshot.flows
                }
                if (deviceSnapshot.credentials) {
                    if (deviceSnapshot.credentials['$']) {
                        const key = settings.get('credentials')?.credentialSecret
                        if (key) {
                            flows.credentials = decryptCredentials(crypto.createHash('sha256').update(key).digest(), deviceSnapshot.credentials)
                        }
                    }
                }
                await NR.runtime.flows.setFlows({ flows })
                this.deployInProgress = false
            } else {
                this.error('Failed to load Node-RED module, unable to reload flows')
            }
        }
    }

    startLogStream () {
        this.logHandler.startLogStream()
    }

    stopLogStream () {
        this.logHandler.stopLogStream()
    }

    startResourceStream () {
        this.logHandler.startResourceStream()
    }

    stopResourceStream () {
        this.logHandler.stopResourceStream()
    }

    async register (otc) {
        if (this.state !== 'unconfigured') {
            throw new Error('Agent is already registered')
        }
        const token = Buffer.from(otc).toString('base64')

        const {
            statusCode,
            body
        } = await ffPost('/api/v1/devices/', {
            setup: true,
            agentHost: os.hostname()
        }, {
            headers: {
                authorization: `Bearer ${token}`
            },
            timeout: {
                request: 10000
            }
        }
        )
        const response = await body.json()
        if (statusCode === 200) {
            this.log('Agent registered successfully')
            this.log(` - team: ${response.team?.name} (${response.team?.id})`)
            this.log(` - instance: ${response.name} (${response.id})`)
            settings.set('deviceId', response.id)
            settings.set('credentials', response.credentials)
            settings.set('team', response.team)
            settings.set('application', response.application)
            settings.set('ownerType', response.ownerType)
            settings.set('name', response.name)
            this.state = 'disconnected'
            this.refreshState()
            this.start()
        }
    }

    async unregister () {
        this.log('Unregistering agent')
        this.stopLogStream()
        this.stopResourceStream()
        this.mqttClient?.disconnect()
        this.mqttClient = null
        settings.reset()
        this.state = 'unconfigured'
        this.refreshState()
        this.RED.comms.publish('flowfuse-remote-agent/state', { state: 'unconfigured' }, true)
    }

    async sendAuditEvent (msg) {
        if (this.deployInProgress && msg.event === 'flows.set') {
            // Don't send an audit event for flows.set triggered by the agent itself - otherwise
            // the platform will request a snapshot to be uploaded, which is unnecessary
            return
        }
        const token = settings.get('credentials')?.token
        if (token) {
            try {
                this.debug(`Sending audit event ${JSON.stringify(msg)}`)
                await ffPost(
                    this.auditUrl,
                    msg,
                    {
                        headers: {
                            Authorization: `Bearer ${token}`
                        }
                    }
                )
            } catch (err) {
                this.error(`Failed to send audit event: ${err.toString()}`)
            }
        }
    }

    async handleActionRequest (command) {
        this.debug(`Handling action request: ${JSON.stringify(command)}`)
        const action = command.payload?.action || ''
        try {
            let result = false
            let error = null
            switch (action) {
                case 'restart': {
                    this.log('Node-RED restart requested')
                    const response = this.mqttClient.buildCommandResponse(command, { success: true })
                    if (response) {
                        // response is a object.
                        // TODO: stringify and base64 encode
                        const responseJSON = JSON.stringify(response)
                        const base64Response = Buffer.from(responseJSON).toString('base64')
                        this.restartNodeRED({ env: { FF_REMOTE_AGENT_CMD_RESPONSE: base64Response } })
                    }
                    result = true
                    break
                }
                default:
                    error = new Error(`Unsupported action requested: ${action}`)
                    error.code = 'unsupported_action'
                    throw error
            }
            if (result) {
                this.mqttClient.sendCommandResponse(command, { success: result })
            } else {
                throw new Error('Requested action ' + action + ' failed')
            }
        } catch (err) {
            this.warn(err.toString())
            this.debug(err)
            const error = {
                message: err.toString(),
                code: err.code || 'unexpected_error',
                error: err.message || 'Unexpected error'
            }
            this.mqttClient.sendCommandResponse(command, { success: false, error })
        }
    }

    loadNodeREDModule () {
        // Attempt to find the path to the Node-RED module
        // process.argv[1] is the path to the main script that started Node-RED, which is usually node_modules/node-red/red.js
        const mainScriptPath = process.argv[1]
        if (/node_modules[\\/]node-red[\\/]red\.js$/.test(mainScriptPath)) {
            const nodeRedModulePath = path.dirname(mainScriptPath)
            return require(nodeRedModulePath)
        }
        return null
    }

    restartNodeRED (options = {}) {
        if (!RESTART_AVAILABLE) {
            const msg = `Unable to restart Node-RED in this environment: Node.js ${process.version} ${os.platform()} ${os.arch()}`
            throw new Error(msg)
        }
        try {
            const args = [process.execPath, ...process.execArgv, ...process.argv.slice(1)]
            process.execve(process.execPath, args, { ...process.env, ...options.env })
        } catch (err) {
            const msg = `Failed to restart Node-RED: Node.js ${process.version} ${os.platform()} ${os.arch()} : ${err.toString()}`
            throw new Error(msg)
        }
    }

    async generateSnapshot () {
        const flows = []
        const credentials = {}
        this.RED.nodes.eachNode(n => {
            flows.push({ ...n })
            const nodeCreds = this.RED.nodes.getCredentials(n.id)
            if (nodeCreds) {
                credentials[n.id] = nodeCreds
            }
        })
        const userPackage = path.join(this.RED.settings.userDir, 'package.json')
        let packageContent = null
        try {
            const packageData = await fs.readFile(userPackage, 'utf-8')
            const packageJson = JSON.parse(packageData)
            if (packageJson.dependencies) {
                packageContent = {
                    modules: packageJson.dependencies
                }
            }
        } catch (err) {
            this.warn(`Failed to read ${userPackage}: ${err.toString()}`)
        }

        const snapshot = {
            package: packageContent,
            flows,
            credentials
        }
        return snapshot
    }

    async ensureFFSettingsDirectory () {
        return fs.mkdir(this.settingsDir, { recursive: true })
    }

    // This must be a synchronous method because it is called during the constructor and must
    // complete before Node-RED starts up.
    loadSnapshot () {
        const snapshotFile = path.join(this.settingsDir, 'snapshot.json')
        try {
            const data = fsSync.readFileSync(snapshotFile, 'utf-8')
            return JSON.parse(data)
        } catch (err) {
            return null
        }
    }

    async saveSnapshot (snapshot) {
        await this.ensureFFSettingsDirectory()
        const snapshotFile = path.join(this.settingsDir, 'snapshot.json')
        this.debug(`Saving snapshot ${snapshot.id} to ${snapshotFile}`)
        await fs.writeFile(snapshotFile, JSON.stringify(snapshot, null, 2), 'utf-8')
        this.currentSnapshot = snapshot
    }

    // This must be a synchronous method because it is called during the constructor and must
    // complete before Node-RED starts up.
    loadSettings () {
        const settingsFile = path.join(this.settingsDir, 'settings.json')
        try {
            const data = fsSync.readFileSync(settingsFile, 'utf-8')
            return JSON.parse(data)
        } catch (err) {
            return null
        }
    }

    async saveSettings (settings) {
        await this.ensureFFSettingsDirectory()
        const settingsFile = path.join(this.settingsDir, 'settings.json')
        this.debug(`Saving settings to ${settingsFile}`)
        await fs.writeFile(settingsFile, JSON.stringify(settings, null, 2), 'utf-8')
        this.currentSettings = settings
    }

    log (message) {
        this.RED.log.info(`[flowfuse-remote-agent] ${message}`)
    }

    debug (message) {
        this.RED.log.debug(`[flowfuse-remote-agent] ${message}`)
    }

    error (message) {
        this.RED.log.error(`[flowfuse-remote-agent] ${message}`)
    }

    warn (message) {
        this.RED.log.warn(`[flowfuse-remote-agent] ${message}`)
    }
}

const encryptionAlgorithm = 'aes-256-ctr';

function decryptCredentials (key, credentials) {
    let creds = credentials['$']
    const initVector = Buffer.from(creds.substring(0, 32), 'hex')
    creds = creds.substring(32)
    const decipher = crypto.createDecipheriv(encryptionAlgorithm, key, initVector)
    const decrypted = decipher.update(creds, 'base64', 'utf8') + decipher.final('utf8')
    return JSON.parse(decrypted)
}
// function encryptCredentials (key, credentials) {
//     const initVector = crypto.randomBytes(16)
//     const cipher = crypto.createCipheriv(encryptionAlgorithm, key, initVector)
//     return { $: initVector.toString('hex') + cipher.update(JSON.stringify(credentials), 'utf8', 'base64') + cipher.final('base64') }
// }

module.exports = { Agent }
