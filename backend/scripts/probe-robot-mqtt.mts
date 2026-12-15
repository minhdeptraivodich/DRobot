import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { connect } from 'mqtt';
import { RobotMqtt, robotMqttPrefix } from '../src/robot-mqtt.js';

const [mode, deviceId = 'ROBOT_01'] = process.argv.slice(2);
if (!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) throw new Error('Invalid device ID');

if (mode === 'control-read') {
  const mqtt = RobotMqtt.fromEnvironment();
  if (!mqtt) throw new Error('Backend is not configured for MQTT');
  try {
    for (let i = 0; i < 24 && !mqtt.ready(); i++) await wait(250);
    console.log('Control MQTT connected and subscribed:', mqtt.ready());
    if (mqtt.ready()) for (let i = 0; i < 3; i++) {
      try {
        const sample = await mqtt.read('', 0, AbortSignal.timeout(1000), deviceId);
        console.log('Sensor reply:', { protocol: sample.control_protocol, mq2Sampled: sample.mq2_sampled,
          mq2Raw: sample.mq2_raw, firmwareGasAlarm: sample.mq2_alarm });
      } catch (error) {
        console.log('Sensor read failed:', error instanceof Error ? error.message : 'unknown');
      }
      await wait(400);
    }
  } finally {
    await mqtt.close();
  }
} else if (mode === 'monitor-listen') {
  const env = process.env;
  if (!env.MQTT_HOST || !env.MQTT_USERNAME || !env.MQTT_PASSWORD) throw new Error('Missing monitor MQTT configuration');
  const client = connect(`mqtts://${env.MQTT_HOST}:${Number(env.MQTT_PORT || 8883)}`, {
    username: env.MQTT_USERNAME, password: env.MQTT_PASSWORD,
    ca: env.MQTT_CA_PATH ? readFileSync(env.MQTT_CA_PATH) : undefined, connectTimeout: 5000, reconnectPeriod: 0,
  });
  let samples = 0;
  try {
    client.on('error', error => console.log('Monitor MQTT connection failed:', (error as NodeJS.ErrnoException).code ?? error.name));
    client.on('connect', () => {
      console.log('Monitor MQTT connected.');
      client.subscribe(`${robotMqttPrefix}/${deviceId}/telemetry`, (error, grants) => {
        console.log('Telemetry subscription accepted:', !error && !!grants?.some(grant => grant.qos < 128));
      });
    });
    client.on('message', (_topic, _payload, packet) => { if (!packet.retain) samples++; });
    await wait(11000);
    console.log('New telemetry packets:', samples);
  } finally {
    await client.endAsync(true);
  }
} else {
  throw new Error('Use control-read or monitor-listen. Neither mode sends motion commands.');
}
