export const trajectoryCsvHeader = 'time_s,distance_to_goal_m,remaining_path_m,actual_velocity_m_s,eta_s,cte_m,x_m,y_m,omega_left_rad_s,omega_right_rad_s,mean_cte_m,rmse_cte_m,encoder_sample_id,timestamp_utc,received_at_utc,theta_rad,yaw_rate_rad_s,segment,esp32_sample_seq';

const numeric = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
const iso = (value: unknown) => typeof value === 'number' && Number.isFinite(new Date(value).getTime()) ? new Date(value).toISOString() : '';
export function trajectoryCsvRow(s: Record<string, unknown>) {
  return [
    ...['time', 'distance', 'remaining', 'velocity', 'eta', 'cte', 'x', 'y', 'omegaLeft', 'omegaRight', 'meanCte', 'rmseCte', 'sampleId'].map(key => numeric(s[key])),
    iso(s.timestampMs), iso(s.receivedAtMs), ...['theta', 'yawRate', 'segment', 'firmwareSequence'].map(key => numeric(s[key])),
  ].join(',');
}
