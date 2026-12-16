const settings = require('./settings')
const mqtt = require('mqtt')
const { randomInt } = require('crypto')
const { IntervalJitter } = require('./utils/IntervalJitter')

// When the broker is unreachable, we keep retrying at the normal reconnect period
// but back off how often the failure is logged: the first failure is logged
// immediately, then reminders are logged at increasing intervals up to the max.
const ERROR_LOG_INITIAL_INTERVAL = 5 * 60 * 1000 // 5 minutes
const ERROR_LOG_MAX_INTERVAL = 30 * 60 * 1000 // 30 minutes

class MqttAgentClient {
    constructor (RED, agent) {
        this.RED = RED
        /** @type {import('./agent').Agent} */
        this.agent = agent
        this.heartbeat = new IntervalJitter()
        this.commandTopic = `ff/v1/${this.agent.teamId}/d/${this.agent.deviceId}/command`
        this.statusTopic = `ff/v1/${this.agent.teamId}/d/${this.agent.deviceId}/status`
        this.logTopic = `ff/v1/${this.agent.teamId}/d/${this.agent.deviceId}/logs`
        this.resourcesTopic = `ff/v1/${this.agent.teamId}/d/${this.agent.deviceId}/resources`
        this.responseTopic = `ff/v1/${this.agent.teamId}/d/${this.agent.deviceId}/response`
        this.commandQueue = Promise.resolve()
        this.resetConnectionErrorState()
    }

    resetConnectionErrorState () {
        this.connectionFailures = 0
        this.lastErrorMessage = null
        this.lastErrorLogTime = 0
        this.errorLogInterval = ERROR_LOG_INITIAL_INTERVAL
    }

    connect () {
        const credentials = settings.get('credentials')?.broker
        this.brokerConfig = {
            clientId: credentials.username,
            username: credentials.username,
            password: credentials.password,
            reconnectPeriod: randomInt(13000, 25000),
            reconnectOnConnackError: true,
            queueQoSZero: false
        }
        const brokerURL = new URL(credentials.url)
        const connectOpts = {
            protocol: brokerURL.protocol.replace(/:$/, ''),
            host: brokerURL.hostname,
            port: brokerURL.port
        }
        const opts = Object.assign({}, connectOpts, this.brokerConfig)
        this.RED.comms.publish('flowfuse-remote-agent/state', { state: 'connecting' }, true)
        this.client = mqtt.connect(opts)
        this.client.on('connect', () => {
            if (this.connectionFailures > 1) {
                this.agent.log(`Connected to FlowFuse after ${this.connectionFailures} failed attempts`)
            } else {
                this.agent.log('Connected to FlowFuse')
            }
            this.resetConnectionErrorState()
            this.RED.comms.publish('flowfuse-remote-agent/state', { state: 'connected' }, true)
            if (process.env.FF_REMOTE_AGENT_CMD_RESPONSE) {
                // If the process was restarted due to a command, send the response to the broker now that we're connected
                const base64Response = process.env.FF_REMOTE_AGENT_CMD_RESPONSE
                delete process.env.FF_REMOTE_AGENT_CMD_RESPONSE
                const responseJSON = Buffer.from(base64Response, 'base64').toString('utf-8')
                try {
                    const response = JSON.parse(responseJSON)
                    this.client.publish(response.topic, JSON.stringify(response.payload))
                } catch (err) {
                    this.agent.warn(`Failed to parse command response from environment variable: ${err}`)
                }
            }
            this.publish(this.statusTopic, JSON.stringify(this.agent.getState()))
        })
        this.client.on('close', () => { })
        this.client.on('reconnect', () => {
            this.RED.comms.publish('flowfuse-remote-agent/state', { state: 'connecting' }, true)
            if (this.connectionFailures === 0) {
                this.agent.log('Reconnecting to FlowFuse')
            } else {
                this.agent.debug('Reconnecting to FlowFuse')
            }
        })
        this.client.on('error', (err) => {
            // this.RED.comms.publish('flowfuse-remote-agent/state', { state: 'error' }, true)
            this.connectionFailures++
            let messages
            if (err.cause) {
                messages = [err.cause.toString()]
            } else if (err.errors && Array.isArray(err.errors)) {
                messages = err.errors.map(e => e.toString())
            } else {
                messages = [err.toString()]
            }
            const errorMessage = messages.join(', ')
            const now = Date.now()
            const errorChanged = errorMessage !== this.lastErrorMessage
            if (errorChanged || now - this.lastErrorLogTime >= this.errorLogInterval) {
                const suffix = this.connectionFailures > 1 ? ` (${this.connectionFailures} failed attempts, still retrying)` : ''
                for (const message of messages) {
                    this.agent.warn(`Connection error: ${message}${suffix}`)
                }
                if (!errorChanged) {
                    // Same error is persisting - wait longer before logging it again
                    this.errorLogInterval = Math.min(this.errorLogInterval * 2, ERROR_LOG_MAX_INTERVAL)
                }
                this.lastErrorMessage = errorMessage
                this.lastErrorLogTime = now
            } else {
                for (const message of messages) {
                    this.agent.debug(`Connection error: ${message}`)
                }
            }
        })

        this.client.on('message', (topic, message, packet) => {
            this.agent.debug(`MQTT message received on topic ${topic}: ${message.toString()}`)

            const topicParts = topic.split('/')
            if (topicParts[5] === 'command') {
                let command
                try {
                    command = JSON.parse(message.toString())
                } catch (err) {
                    this.agent.warn(`Ignoring invalid command message: ${err.toString()}`)
                    return
                }
                this.handleCommand(command)
            }
        })

        this.client.subscribe([this.commandTopic])

        const period = 60
        const jitter = 10
        this.agent.log(`Starting MQTT heartbeat thread. Interval: ${period}s (±${jitter / 2}s)`)
        // initial heartbeat to be operated at 255ms (±250ms)
        this.heartbeat.start({ interval: period * 1000, jitter: jitter * 1000, firstInterval: 10, firstJitter: 500 }, () => {
            this.sendStatus()
        })
    }

    /**
     * Commands that change the Node-RED install (update, restart) are run one at a time, in the
     * order received. Nothing thrown by a command may escape: an unhandled rejection here would
     * be fatal to the Node-RED process.
     */
    handleCommand (command) {
        const run = async () => {
            try {
                if (command.command === 'update') {
                    this.agent.debug('Received update command')
                    await this.agent.handleUpdateCommand(command)
                } else if (command.command === 'startLog') {
                    this.agent.startLogStream()
                } else if (command.command === 'stopLog') {
                    this.agent.stopLogStream()
                } else if (command.command === 'startResources') {
                    this.agent.startResourceStream()
                } else if (command.command === 'stopResources') {
                    this.agent.stopResourceStream()
                } else if (command.command === 'upload') {
                    const snapshot = await this.agent.generateSnapshot()
                    this.sendCommandResponse(command, snapshot)
                } else if (command.command === 'action') {
                    await this.agent.handleActionRequest(command)
                }
            } catch (err) {
                this.agent.error(`Failed to handle ${command?.command} command: ${err.toString()}`)
                this.agent.debug(err)
            }
        }
        if (command.command === 'update' || command.command === 'action') {
            this.commandQueue = this.commandQueue.then(run)
        } else {
            run()
        }
    }

    disconnect () {
        this.heartbeat.stop()
        this.client.end(true)
    }

    publish (topic, message, options) {
        this.agent.debug(`[PUB] ${topic} ${JSON.stringify(message)}`)
        this.client.publish(topic, message, options)
    }

    sendStatus () {
        const payload = this.agent.getState()
        if (!payload) {
            return
        }
        if (this.client.connected) {
            this.agent.debug('Sending status message')
            this.agent.debug(this.statusTopic)
            this.agent.debug(JSON.stringify(payload))
            this.client.publish(this.statusTopic, JSON.stringify(payload))
        }
    }

    buildCommandResponse (request, response) {
        const correlationData = request?.correlationData
        const responseTopic = request?.responseTopic || this.responseTopic
        const userProperties = request?.userProperties || {}
        const command = request?.command

        if (!correlationData || !responseTopic || !command) {
            this.agent.warn('Invalid command response, cannot send response to forge platform')
            return
        }
        const message = {
            teamId: this.agent.teamId, // for message routing and verification
            deviceId: this.agent.deviceId, // for message routing and verification
            command, // for command response verification
            correlationData, // for correlating response with request
            userProperties, // for any additional metadata
            payload: response // the actual response payload
        }
        return {
            topic: responseTopic,
            payload: message
        }
    }

    sendCommandResponse (request, response) {
        const message = this.buildCommandResponse(request, response)
        if (!message) {
            return
        }
        const messageJSON = JSON.stringify(message.payload)
        this.client.publish(message.topic, messageJSON, (err) => {
            if (err) {
                this.agent.warn(`Error sending response to command ${request?.command}: ${err}`)
            }
        })
    }

    publishToLogStream (logMessage) {
        if (this.client.connected) {
            this.client.publish(this.logTopic, JSON.stringify(logMessage))
        }
    }

    publishToResourceStream (sample) {
        if (this.client.connected) {
            this.client.publish(this.resourcesTopic, JSON.stringify(sample))
        }
    }
}

module.exports = { MqttAgentClient }
