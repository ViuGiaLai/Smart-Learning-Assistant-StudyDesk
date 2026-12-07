import { create } from "zustand";

import { ApiError, api } from "../api/client";
import type { Device, RegisteredDevice, SensorReading } from "../api/types";

type Output = "fan" | "led";
interface OutputControl {
  revision: number;
  desired: boolean;
  pending: boolean;
  startedAt: number;
  error?: string;
}

// Serialize commands per output, not per screen: a slow ON must never arrive after OFF.
const outputQueues = new Map<string, Promise<void>>();
const outputTimers = new Map<string, ReturnType<typeof setTimeout>>();
const outputReports = new Map<string, { reading: SensorReading; snapshot: boolean }>();
let generation = 0;
let revision = 0;
export const outputKey = (deviceId: string, output: Output) => `${deviceId}:${output}`;

interface DeviceState {
  devices: Device[];
  selectedId: string | null;
  loading: boolean;
  error: string | null;
  fanStates: Record<string, boolean>;
  ledStates: Record<string, boolean>;
  outputControls: Record<string, OutputControl>;
  reportedOutputs: Record<string, boolean>;
  outputReportTimes: Record<string, number>;
  toggleOutput: (deviceId: string, output: Output, fallback: boolean) => Promise<void>;
  reconcileOutputs: (deviceId: string, reading: SensorReading, snapshot?: boolean) => void;
  setFanState: (deviceId: string, on: boolean) => void;
  setLedState: (deviceId: string, on: boolean) => void;
  refresh: () => Promise<void>;
  select: (deviceId: string) => void;
  register: (deviceCode: string, name: string) => Promise<RegisteredDevice>;
  reset: () => void;
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Không tải được thiết bị";
}

export const useDeviceStore = create<DeviceState>((set, get) => ({
  devices: [],
  selectedId: null,
  loading: false,
  error: null,
  fanStates: {},
  ledStates: {},
  outputControls: {},
  reportedOutputs: {},
  outputReportTimes: {},

  async toggleOutput(deviceId, output, fallback) {
    const key = outputKey(deviceId, output);
    const stateKey = output === "fan" ? "fanStates" : "ledStates";
    const before = get()[stateKey][deviceId] ?? fallback;
    const desired = !before;
    const commandRevision = ++revision;
    const startedAt = Date.now();
    const commandGeneration = generation;
    const oldTimer = outputTimers.get(key);
    if (oldTimer) clearTimeout(oldTimer);
    set((state) => ({
      [stateKey]: { ...state[stateKey], [deviceId]: desired },
      outputControls: {
        ...state.outputControls,
        [key]: { revision: commandRevision, desired, pending: true, startedAt },
      },
    }));

    const isCurrent = () => generation === commandGeneration &&
      get().outputControls[key]?.revision === commandRevision;
    const fail = (error: string) => {
      if (!isCurrent()) return;
      set((state) => ({
        [stateKey]: {
          ...state[stateKey],
          [deviceId]: state.reportedOutputs[key] ?? before,
        },
        outputControls: {
          ...state.outputControls,
          [key]: { revision: commandRevision, desired, pending: false, error, startedAt },
        },
      }));
    };
    const task = (outputQueues.get(key) ?? Promise.resolve()).then(async () => {
      if (generation !== commandGeneration) return;
      try {
        const result = await api.sendCommand(deviceId, output === "fan" ? "set_fan" : "set_led", desired);
        if (!result.delivered) {
          fail("MQTT chưa kết nối — lệnh chưa được gửi tới thiết bị.");
        } else if (isCurrent() && get().outputControls[key]?.pending) {
          // delivered means broker submission, NOT an acknowledgement from the ESP32.
          outputTimers.set(key, setTimeout(() => {
            outputTimers.delete(key);
            fail("Chưa nhận xác nhận trạng thái từ thiết bị. Hãy kiểm tra kết nối.");
          }, 20000));
        }
      } catch (error) {
        fail(messageOf(error));
      }
    });
    outputQueues.set(key, task);
    await task;
    if (outputQueues.get(key) === task) {
      outputQueues.delete(key);
      // The device may report before the HTTP response has finished arriving.
      const report = outputReports.get(key);
      if (report && isCurrent()) get().reconcileOutputs(deviceId, report.reading, report.snapshot);
    }
  },

  reconcileOutputs(deviceId, reading, snapshot = false) {
    const recordedAt = Date.parse(reading.recorded_at);
    for (const output of ["fan", "led"] as const) {
      const value = output === "fan" ? reading.fan_on : reading.led_on;
      if (typeof value !== "boolean") continue;
      const key = outputKey(deviceId, output);
      const stateKey = output === "fan" ? "fanStates" : "ledStates";
      const state = get();
      if (Number.isFinite(recordedAt) && recordedAt < (state.outputReportTimes[key] ?? 0)) continue;
      const control = state.outputControls[key];
      outputReports.set(key, { reading, snapshot });
      // Snapshots and in-flight telemetry must not overwrite the latest button intent.
      const confirmed = control?.pending && !snapshot && value === control.desired &&
        Date.parse(reading.received_at) >= control.startedAt && !outputQueues.has(key);
      const keepDesired = control?.pending && !confirmed;
      set((current) => ({
        reportedOutputs: { ...current.reportedOutputs, [key]: value },
        outputReportTimes: { ...current.outputReportTimes, [key]: Number.isFinite(recordedAt) ? recordedAt : 0 },
        [stateKey]: keepDesired ? current[stateKey] : { ...current[stateKey], [deviceId]: value },
        outputControls: confirmed ? {
          ...current.outputControls,
          [key]: { ...control, pending: false },
        } : current.outputControls,
      }));
      if (confirmed) {
        const timer = outputTimers.get(key);
        if (timer) clearTimeout(timer);
        outputTimers.delete(key);
      }
    }
  },

  setFanState(deviceId, on) {
    set((state) => ({ fanStates: { ...state.fanStates, [deviceId]: on } }));
  },

  setLedState(deviceId, on) {
    set((state) => ({ ledStates: { ...state.ledStates, [deviceId]: on } }));
  },

  async refresh() {
    set({ loading: true, error: null });
    try {
      const devices = await api.listDevices();
      const current = get().selectedId;
      const stillExists = devices.some((device) => device.id === current);
      set({
        devices,
        selectedId: stillExists ? current : (devices[0]?.id ?? null),
        loading: false,
      });
    } catch (error) {
      set({ loading: false, error: messageOf(error) });
    }
  },

  select(deviceId) {
    set({ selectedId: deviceId });
  },

  async register(deviceCode, name) {
    const device = await api.registerDevice(deviceCode.trim().toUpperCase(), name.trim());
    set((state) => ({ devices: [...state.devices, device], selectedId: device.id }));
    return device;
  },

  reset() {
    generation++;
    for (const timer of outputTimers.values()) clearTimeout(timer);
    outputTimers.clear();
    outputQueues.clear();
    outputReports.clear();
    set({ devices: [], selectedId: null, error: null, loading: false,
      fanStates: {}, ledStates: {}, outputControls: {}, reportedOutputs: {}, outputReportTimes: {} });
  },
}));
