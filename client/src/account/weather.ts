import { call } from "./api";

// The server's weather alert settings, which only an admin sees or changes.

export interface WeatherAlert {
  event: string;
  /** The weather service's own line about it, such as when it ends. */
  headline: string | null;
}

export interface WeatherSettings {
  on: boolean;
  latitude: number | null;
  longitude: number | null;
  /** The kinds of alert that hold the charge limit at full, by the weather service's names for them. */
  alerts: string[];
  /** How long after the last of them clears the charge limit goes back. */
  wait_minutes: number;
}

export interface WeatherState extends WeatherSettings {
  /** Whether the device reports a position of its own, which is used in place of the one entered. */
  gps: boolean;
  /** Whether the device has a charge limit for alerts to raise. */
  charge_limit: boolean;
  checked_s_ago: number | null;
  /** Why the alerts cannot be checked or acted on now, while the setting is on. */
  problem: string | null;
  /** The chosen alerts in force when last checked. */
  in_force: WeatherAlert[];
  /** Whether an alert holds the charge limit at full now. */
  raised: boolean;
  /** Every kind of alert the weather service issues. */
  alert_types: string[];
}

export const getWeather = (csrf: string) => call<WeatherState>("GET", "/weather", csrf);

export const setWeather = (csrf: string, settings: WeatherSettings) =>
  call<WeatherState>("PUT", "/weather", csrf, settings);
