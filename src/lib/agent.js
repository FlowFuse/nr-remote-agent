const childProcess = require('node:child_process')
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

const NPM_INSTALL_TIMEOUT = 10 * 60 * 1000

/**
 * Restarting uses process.execve. It is only available from Node.js 22.15 / 23.11, and on
 * Windows (and IBM i) the function exists but throws when called, so a platform check is needed.
 */
function isRestartSupported () {
    return typeof process.execve === 'function' && process.platform !== 'win32' && process.platform !== 'os400'
}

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
        // - on load - so must be synchronous so it completes before Node-RED starts up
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

        const NR = this.loadNodeREDModule()
        if (NR) {
            // TODO: this uses internal API access to inject settings.
            // This is not documented and will change in NR 6, but for now it's the only
            // way to do it.
            const settingsObject = {
                forgeURL: settings.get('forgeURL'),
                projectID: this.currentProject?.id || undefined,
                applicationID: this.currentApplication?.id || undefined,
                teamID: this.teamId,
                deviceId: this.deviceId
            }
            if (this.licensed) {
                const token = settings.get('credentials')?.token
                const brokerURL = settings.get('credentials')?.broker?.url

                // @flowfuse/nr-project-nodes
                const projectCommsEnabled = this.currentSettings?.features?.projectComms || false
                settingsObject.projectLink = {
                    featureEnabled: projectCommsEnabled,
                    token,
                    broker: {
                        url: brokerURL || '',
                        username: brokerURL ? settings.get('credentials')?.broker.username : '',
                        password: brokerURL ? settings.get('credentials')?.broker.password : ''
                    },
                    teamBrokerEnabled: projectCommsEnabled && this.currentSettings?.features?.teamBroker
                }

                // @flowfuse/nr-mqtt-nodes
                const teamBrokerEnabled = this.currentSettings?.features?.teamBroker || false
                settingsObject.mqttNodes = {
                    featureEnabled: teamBrokerEnabled,
                    token,
                    linked: !!this.currentSettings?.mqttNodes?.linked,
                    broker: {
                        url: teamBrokerEnabled ? brokerURL || '' : '',
                        username: teamBrokerEnabled ? (this.currentSettings?.mqttNodes?.username || `device:${this.deviceId}` || '') : '',
                        password: teamBrokerEnabled ? (this.currentSettings?.mqttNodes?.password || settings.get('credentials')?.broker.password || '') : ''
                    }
                }

                // @flowfuse/nr-tables-nodes
                if (this.currentSettings?.features?.tables) {
                    settingsObject.tables = {
                        featureEnabled: true,
                        token: settings.get('credentials')?.token
                    }
                }

                // @flowfuse/nr-assistant
                const assistantEnabled = this.currentSettings?.assistant?.enabled || false
                settingsObject.assistant = {
                    enabled: assistantEnabled,
                    url: `${settingsObject.forgeURL}/api/v1/assistant/`, // URL for the assistant service
                    token,
                    requestTimeout: this.currentSettings?.assistant?.requestTimeout || 60000 // timeout for assistant requests
                }
                if (this.currentSettings?.assistant?.mcp && typeof this.currentSettings.assistant.mcp === 'object') {
                    settingsObject.assistant.mcp = this.currentSettings.assistant.mcp
                }
                if (this.currentSettings?.assistant?.completions && typeof this.currentSettings.assistant.completions === 'object') {
                    settingsObject.assistant.completions = this.currentSettings.assistant.completions
                }
            }
            NR.runtime._.settings.flowforge = settingsObject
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
            await this.applySnapshot(deviceSnapshot)
        }
    }

    async applySnapshot (deviceSnapshot) {
        // A device with no target snapshot is sent a starter snapshot (id '0') or an empty object.
        // There are no flows to apply, so the existing flows are left alone.
        const isStarter = !deviceSnapshot?.id || deviceSnapshot.id === '0'
        const attemptKey = isStarter ? 'starter' : deviceSnapshot.id
        if (this.failedAttemptKey === attemptKey) {
            // Already failed with this snapshot. The platform repeats the update command until the
            // device reports the snapshot, so don't retry (and stop the flows again) every time.
            this.debug(`Not retrying snapshot ${attemptKey}, it failed earlier`)
            return
        }
        const NR = this.loadNodeREDModule()
        if (!NR) {
            this.failedAttemptKey = attemptKey
            this.error('Failed to load Node-RED module, unable to apply update')
            return
        }
        if (!isStarter && !Array.isArray(deviceSnapshot.flows)) {
            this.failedAttemptKey = attemptKey
            this.error(`Snapshot ${deviceSnapshot.id} has no flows, not applying it`)
            return
        }

        let flowsStopped = false
        this.deployInProgress = true
        try {
            if (isStarter) {
                this.log('No snapshot is deployed to this device, keeping the existing flows')
            } else {
                this.log(`Applying snapshot "${deviceSnapshot.name}" (${deviceSnapshot.id})`)
            }

            const modulesChanged = await this.updateModules(deviceSnapshot)

            if (!isStarter) {
                // Use internal API to stop flows. This API is not documented
                // and will change in NR 6 - but for now, it's our best option.
                await NR.runtime._.flows.stopFlows()
                flowsStopped = true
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
                // Only record the snapshot as applied once it has been
                await this.saveSnapshot(deviceSnapshot)
            }
            this.failedAttemptKey = null

            if (modulesChanged) {
                // Node-RED only loads nodes at startup, so installed or updated modules need a restart
                if (isRestartSupported()) {
                    this.log('Restarting Node-RED to apply module updates')
                    await this.restartNodeRED()
                } else {
                    this.warn('Node-RED modules were updated. Restart Node-RED to load them (restart is not supported on this platform)')
                }
            }
            if (flowsStopped) {
                flowsStopped = false
                await NR.runtime._.flows.startFlows()
            }
        } catch (err) {
            this.failedAttemptKey = attemptKey
            this.error(`Failed to apply ${isStarter ? 'update' : `snapshot ${deviceSnapshot.id}`}: ${err.toString()}`)
            this.debug(err)
            if (flowsStopped) {
                // Don't leave the user's flows stopped
                await NR.runtime._.flows.startFlows().catch(e => this.error(`Failed to restart flows: ${e.toString()}`))
            }
        } finally {
            this.deployInProgress = false
        }
    }

    async updateModules (snapshot) {
        /*
        * So then, we need to update the modules in the Node-RED environment.
        * This is a bit tricky because we need to run `npm install` in the userDir, and we need to make sure that we don't break anything.
        * We also need to make sure that we don't block the main thread for too long, so we'll spawn a child process to do the work.
        * Requirements:
        *  - identify what modules to install
        *    - specified in the current snapshot - `settings.palette.modules`
        *    - any FF specific things (just placeholder this bit for now)
        *      - ff assistant
        *      - ff nodes
        *      - THIS PLUGIN
        *  - Read the existing package.json file in the userDir, and merge the dependencies with the new ones
        *      - we merge because we don't want to accidentally remove anything preinstalled (such as vendor specific modules)
        *      - backup the package.json file before we modify it
        *      - write the new package.json file with the merged dependencies
        *  - Run npm install
        *     - TODO: do we prep for the chaos of npm 12 and allow-scripts? Or just assume npm 11 for now?
        *        - Version check. If npm 12 use the dangerously-allow-scripts (check spelling) option for now
        *  - Report whether any module's installed version changed, as Node-RED needs a restart to load it.
        *  - If npm fails, put the original package.json back and throw.
        */
        const userDir = this.RED.settings.userDir
        const packageFile = path.join(userDir, 'package.json')

        // 1. Identify the modules to install
        // Snapshot modules take precedence over the FlowFuse defaults
        const requiredModules = {
            ...this.getFlowFuseModules(),
            ...snapshot?.settings?.palette?.modules
        }

        // 2. Read the existing package.json and merge the dependencies
        let packageJson
        try {
            packageJson = JSON.parse(await fs.readFile(packageFile, 'utf-8'))
        } catch (err) {
            if (err.code !== 'ENOENT') {
                throw new Error(`Failed to read ${packageFile}: ${err.toString()}`)
            }
            packageJson = {
                name: 'node-red-project',
                description: 'A Node-RED Project',
                version: '0.0.1',
                private: true
            }
        }
        const existingDependencies = packageJson.dependencies || {}
        const mergedDependencies = { ...existingDependencies, ...requiredModules }
        const changed = Object.keys(mergedDependencies).some(name => existingDependencies[name] !== mergedDependencies[name])
        if (!changed) {
            this.debug('Node-RED modules are up to date')
            return false
        }
        this.log('Installing Node-RED modules:')
        for (const [name, version] of Object.entries(requiredModules)) {
            if (existingDependencies[name] !== version) {
                this.log(` - ${name}: ${existingDependencies[name] || '(new)'} -> ${version}`)
            }
        }

        // Backup the existing package.json before modifying it
        let hadPackageFile = true
        try {
            await fs.copyFile(packageFile, `${packageFile}.bak`)
        } catch (err) {
            if (err.code !== 'ENOENT') {
                throw new Error(`Failed to backup ${packageFile}: ${err.toString()}`)
            }
            hadPackageFile = false
        }
        const versionsBefore = await this.getInstalledVersions(userDir, Object.keys(requiredModules))
        packageJson.dependencies = mergedDependencies
        await fs.writeFile(packageFile, JSON.stringify(packageJson, null, 4), 'utf-8')

        // 3. Run npm install
        try {
            await this.runNpmInstall(userDir)
        } catch (err) {
            // Put package.json back, otherwise it would list modules that are not installed
            // and the next update would see them as up to date.
            if (hadPackageFile) {
                await fs.copyFile(`${packageFile}.bak`, packageFile).catch(() => {})
            } else {
                await fs.rm(packageFile, { force: true }).catch(() => {})
            }
            throw new Error(`Failed to install Node-RED modules: ${err.toString()}`)
        }

        // 4. Node-RED needs a restart to load modules whose installed version changed
        const versionsAfter = await this.getInstalledVersions(userDir, Object.keys(requiredModules))
        return Object.keys(versionsAfter).some(name => versionsAfter[name] !== versionsBefore[name])
    }

    async getInstalledVersions (userDir, names) {
        const versions = {}
        for (const name of names) {
            try {
                const modulePackage = JSON.parse(await fs.readFile(path.join(userDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf-8'))
                versions[name] = modulePackage.version
            } catch (err) {
                versions[name] = null
            }
        }
        return versions
    }

    /**
     * Get the FlowFuse specific modules that should always be installed.
     * @returns {Object} module name -> version
     */
    getFlowFuseModules () {
        return {
            '@flowfuse/nr-project-nodes': 'latest',
            '@flowfuse/nr-assistant': 'latest',
            '@flowfuse/nr-tables-nodes': 'latest',
            '@flowfuse/nr-mqtt-nodes': 'latest',
            '@flowfuse/nr-remote-agent': 'latest'
        }
    }

    /**
     * Run `npm install` in the given directory, in a child process.
     * @param {string} cwd directory to run in
     */
    async runNpmInstall (cwd) {
        const npmVersion = await this.runNpm(['--version'], cwd, 30 * 1000)
        const npmMajor = parseInt(npmVersion.trim().split('.')[0], 10)
        const args = ['install', '--no-audit', '--no-update-notifier', '--no-fund', '--omit=dev']
        if (npmMajor >= 12) {
            // npm 12 no longer runs install scripts by default
            args.push('--dangerously-allow-all-scripts')
        }
        this.log(`Running npm install (npm v${npmVersion.trim()})`)
        await this.runNpm(args, cwd, NPM_INSTALL_TIMEOUT)
        this.log('npm install complete')
    }

    runNpm (args, cwd, timeout) {
        return new Promise((resolve, reject) => {
            const isWindows = process.platform === 'win32'
            const child = childProcess.spawn(isWindows ? 'npm.cmd' : 'npm', args, {
                cwd,
                shell: isWindows,
                windowsHide: true,
                timeout
            })
            let stdout = ''
            let stderr = ''
            child.stdout.on('data', data => { stdout += data })
            child.stderr.on('data', data => { stderr += data })
            child.on('error', reject)
            child.on('close', (code, signal) => {
                if (code === 0) {
                    resolve(stdout)
                } else {
                    this.debug(stdout)
                    this.debug(stderr)
                    reject(new Error(`npm ${args[0]} ${signal ? `was stopped (${signal}, timeout ${timeout}ms)` : `exited with code ${code}`}: ${stderr.trim()}`))
                }
            })
        })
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
                        await this.restartNodeRED({ env: { FF_REMOTE_AGENT_CMD_RESPONSE: base64Response } })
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
        // process.argv[1] is the path to the main script that started Node-RED, which is usually node_modules/node-red/red.js.
        // When started through a bin shim (global install, pm2, systemd) it is a symlink, so resolve it first.
        let mainScriptPath = process.argv[1]
        if (!mainScriptPath) {
            return null
        }
        try {
            mainScriptPath = fsSync.realpathSync(mainScriptPath)
        } catch (err) {
            // fall back to the unresolved path
        }
        if (/node_modules[\\/]node-red[\\/]red\.js$/.test(mainScriptPath)) {
            const nodeRedModulePath = path.dirname(mainScriptPath)
            return require(nodeRedModulePath)
        }
        return null
    }

    async restartNodeRED (options = {}) {
        if (!isRestartSupported()) {
            const msg = `Unable to restart Node-RED in this environment: Node.js ${process.version} ${os.platform()} ${os.arch()}`
            throw new Error(msg)
        }
        // execve replaces the process without running Node-RED's shutdown, so stop the flows first
        // to let nodes close their connections.
        const NR = this.loadNodeREDModule()
        let flowsStopped = false
        try {
            if (NR) {
                await NR.runtime._.flows.stopFlows()
                flowsStopped = true
            }
            const args = [process.execPath, ...process.execArgv, ...process.argv.slice(1)]
            process.execve(process.execPath, args, { ...process.env, ...options.env })
        } catch (err) {
            if (flowsStopped) {
                // Still running, so don't leave the flows stopped
                await NR.runtime._.flows.startFlows().catch(() => {})
            }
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

const encryptionAlgorithm = 'aes-256-ctr'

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
