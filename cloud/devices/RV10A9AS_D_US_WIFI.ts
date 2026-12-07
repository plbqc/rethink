import HADevice from './base'
import { Device as Thinq2Device } from '../thinq2/device'
import { type Connection } from '../homeassistant'
import { type Metadata } from '../thinq'
import { allowExtendedType } from '@/util/casting'
import AABBDevice from './aabb_device'
import { Enum } from '@/util/enum'
import { STATES, DRY_LEVELS, TEMPERATURES, ERRORS } from './dryer_common'

// LG electric steam dryer, modelId "RV10A9AS_D_US_WIFI" (nameplate DLEX7300VE; QCA4010 modem,
// clip_hna_v1.9.230). The status record is the DLE7300WE's (RV13U6AM8W_D_US_WIFI) through byte 17, but three
// bytes shorter: 26 bytes, led by 0x18 instead of 0x1b. Offsets count from the record's first byte:
//   [1] 0x18 length marker   [2] state        [3..4] remaining h:m   [5..6] estimated total h:m
//   [7] course               [8] error        [9] dry level          [10] temperature
//   [19..20] energy so far this cycle, big-endian   [21] previous state
// Worked out from one full Normal cycle (Standby -> Drying -> Cooling -> End -> Off). Course, dry level and
// temperature follow the DLE7300WE's codes; only Normal / Normal / Medium were exercised.
const RECORD_LENGTH = 26

// Same codes as the DLE7300WE. Only Normal (0x03) has been seen on this model.
const COURSES = Enum.of({
    Off: 0x00,
    'Heavy Duty': 0x01,
    Normal: 0x03,
    'Perm Press': 0x04,
    Delicates: 0x05,
    Bedding: 0x07,
    'Speed Dry': 0x10,
    'Air Dry': 0x11,
    'Time Dry': 0x12,
})

// The family-wide read-only "report your state" request (see RV13U6AM8W_D_US_WIFI).
const STATUS_REQUEST = 'F0ED1121010000001800'

const PHASE_OFFSET = 2
const TIME_HOUR_OFFSET = 3
const TIME_MIN_OFFSET = 4
// The estimate starts at the course's time (0:57 for this Normal run), stays fixed while the countdown runs,
// and is revised when sensor drying extends the cycle: at 8 minutes left it jumped to 1:05 as the countdown
// went back up to 15. From then on it alternated between 1:04 and 1:05 on successive frames.
const ESTIMATE_HOUR_OFFSET = 5
const ESTIMATE_MIN_OFFSET = 6
const COURSE_OFFSET = 7
const ERROR_OFFSET = 8
const DRY_LEVEL_OFFSET = 9
const TEMP_OFFSET = 10
// A counter that starts at 0 with the cycle, climbs about 4 per minute while the drum turns without heat
// (start of the cycle, cooling) and 25-75 per minute while heating, and stops when the cycle ends: 1779
// for this 65-minute cycle. That matches energy in Wh for a ~240 W motor plus a cycling heater element.
// Not yet checked against the LG app's figure for the same cycle.
const ENERGY_OFFSET = 19

export default class Device extends AABBDevice {
    constructor(HA: Connection, thinq: Thinq2Device, meta: Metadata) {
        // Ack every frame as the cloud would, like the other RV1x dryers.
        super(HA, thinq, true)
        this.setConfig(
            allowExtendedType({
                ...HADevice.config(meta, { name: 'LG Dryer' }),
                components: {
                    status: {
                        platform: 'sensor',
                        unique_id: '$deviceid-status',
                        state_topic: '$this/status',
                        name: 'Status',
                        icon: 'mdi:state-machine',
                        device_class: 'enum',
                        options: STATES.options,
                    },
                    error: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-error',
                        state_topic: '$this/error',
                        name: 'Error',
                        icon: 'mdi:check-circle',
                        device_class: 'problem',
                        entity_category: 'diagnostic',
                    },
                    error_message: {
                        platform: 'sensor',
                        unique_id: '$deviceid-error-message',
                        state_topic: '$this/error_message',
                        name: 'Error message',
                        icon: 'mdi:alert-circle-outline',
                        device_class: 'enum',
                        entity_category: 'diagnostic',
                        options: ERRORS.options,
                    },
                    remaining_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-remaining_time',
                        state_topic: '$this/remaining_time',
                        name: 'Remaining time',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                    },
                    estimated_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-estimated_time',
                        state_topic: '$this/estimated_time',
                        name: 'Estimated total time',
                        icon: 'mdi:timer-sand',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                    },
                    power: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-power',
                        state_topic: '$this/power',
                        name: 'Power',
                        icon: 'mdi:tumble-dryer',
                        device_class: 'running',
                    },
                    course: {
                        platform: 'sensor',
                        unique_id: '$deviceid-course',
                        state_topic: '$this/course',
                        name: 'Course',
                        icon: 'mdi:tumble-dryer',
                        device_class: 'enum',
                        options: COURSES.options,
                    },
                    temp: {
                        platform: 'sensor',
                        unique_id: '$deviceid-temp',
                        state_topic: '$this/temp',
                        name: 'Temperature',
                        icon: 'mdi:thermometer',
                        device_class: 'enum',
                        options: TEMPERATURES.options,
                    },
                    dry_level: {
                        platform: 'sensor',
                        unique_id: '$deviceid-dry_level',
                        state_topic: '$this/dry_level',
                        name: 'Dry level',
                        icon: 'mdi:water-percent',
                        device_class: 'enum',
                        options: DRY_LEVELS.options,
                    },
                    cycle_energy: {
                        platform: 'sensor',
                        unique_id: '$deviceid-cycle_energy',
                        state_topic: '$this/cycle_energy',
                        name: 'Cycle energy',
                        icon: 'mdi:lightning-bolt-circle',
                        device_class: 'energy',
                        unit_of_measurement: 'Wh',
                        state_class: 'total_increasing',
                    },
                },
            }),
        )
    }

    private processRecord(rec: Buffer) {
        const phase = rec[PHASE_OFFSET]
        // Off and End keep the last countdown value (1 min); nothing is left to run.
        const idle = phase === STATES.unmap('Off') || phase === STATES.unmap('End')

        this.publishProperty('status', STATES.map(phase))
        const error = rec[ERROR_OFFSET]
        this.publishProperty('error_message', ERRORS.map(error)) // publish message before set error state
        this.publishProperty('error', error ? 'ON' : 'OFF')
        this.publishProperty('remaining_time', idle ? 0 : rec[TIME_HOUR_OFFSET] * 60 + rec[TIME_MIN_OFFSET])
        this.publishProperty('estimated_time', rec[ESTIMATE_HOUR_OFFSET] * 60 + rec[ESTIMATE_MIN_OFFSET])
        this.publishProperty('power', phase !== 0 ? 'ON' : 'OFF')
        this.publishProperty('course', COURSES.map(rec[COURSE_OFFSET]))
        this.publishProperty('temp', TEMPERATURES.map(rec[TEMP_OFFSET]))
        this.publishProperty('dry_level', DRY_LEVELS.map(rec[DRY_LEVEL_OFFSET]))
        this.publishProperty('cycle_energy', rec.readUInt16BE(ENERGY_OFFSET))
    }

    start() {
        this.send(Buffer.from(STATUS_REQUEST, 'hex'))
    }

    processAABB(buf: Buffer) {
        // 0x31 identity, 0x72 heartbeat, 0x85, 0xE1 cycle summary and an oversized 0xEC are not decoded.
        this.processCommonStatus(buf, 0x30, RECORD_LENGTH, this.processRecord)
    }
}
