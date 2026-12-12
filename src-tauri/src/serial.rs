//! Serial Monitor: COM ports (UART over ST-LINK VCP, USB-UART adapters...),
//! streamed to the front end through `serial://data` events.

use serde::Serialize;
use serialport::{DataBits, FlowControl, Parity, SerialPort, SerialPortType, StopBits};
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// Read timeout: how long a read waits for the first byte. Writes share the
/// handle (and its timeouts) and wait for a pending read, so keep it short.
const READ_TIMEOUT: Duration = Duration::from_millis(10);
/// Batch incoming bytes for this long, so a fast stream doesn't flood the UI with events.
const BATCH: Duration = Duration::from_millis(16);

struct Port {
    name: String,
    port: Box<dyn SerialPort>,
    stop: Arc<AtomicBool>,
    reader: Option<JoinHandle<()>>,
}

#[derive(Default)]
pub struct SerialState {
    ports: Mutex<HashMap<u32, Port>>,
    next_id: AtomicU32,
}

#[derive(Serialize, Clone)]
pub struct PortInfo {
    name: String,
    /// "STMicroelectronics STLink Virtual COM Port", "USB Serial Device"...
    description: String,
    manufacturer: String,
    vid: Option<u16>,
    pid: Option<u16>,
    serial: String,
}

#[derive(Serialize, Clone)]
struct SerialData {
    id: u32,
    data: Vec<u8>,
}

#[derive(Serialize, Clone)]
struct SerialClosed {
    id: u32,
    error: String,
}

/// COM ports, sorted by number (COM3 before COM10).
#[tauri::command]
pub async fn serial_ports() -> Result<Vec<PortInfo>, String> {
    tauri::async_runtime::spawn_blocking(list_ports).await.map_err(|e| e.to_string())?
}

fn list_ports() -> Result<Vec<PortInfo>, String> {
    let mut ports: Vec<PortInfo> = serialport::available_ports()
        .map_err(|e| format!("Could not list the serial ports: {e}"))?
        .into_iter()
        .map(|p| match p.port_type {
            SerialPortType::UsbPort(u) => PortInfo {
                name: p.port_name,
                description: u.product.unwrap_or_default(),
                manufacturer: u.manufacturer.unwrap_or_default(),
                vid: Some(u.vid),
                pid: Some(u.pid),
                serial: u.serial_number.unwrap_or_default(),
            },
            SerialPortType::BluetoothPort => PortInfo { name: p.port_name, description: "Bluetooth".into(), manufacturer: String::new(), vid: None, pid: None, serial: String::new() },
            _ => PortInfo { name: p.port_name, description: String::new(), manufacturer: String::new(), vid: None, pid: None, serial: String::new() },
        })
        .collect();
    ports.sort_by_key(|p| port_sort_key(&p.name));
    ports.dedup_by(|a, b| a.name == b.name);
    Ok(ports)
}

fn port_sort_key(name: &str) -> (String, u32) {
    let digits = name.trim_start_matches(|c: char| !c.is_ascii_digit());
    let prefix = &name[..name.len() - digits.len()];
    (prefix.to_ascii_uppercase(), digits.parse().unwrap_or(u32::MAX))
}

fn parse_data_bits(n: u8) -> Result<DataBits, String> {
    match n {
        5 => Ok(DataBits::Five),
        6 => Ok(DataBits::Six),
        7 => Ok(DataBits::Seven),
        8 => Ok(DataBits::Eight),
        _ => Err(format!("{n} data bits is not supported (use 5 to 8).")),
    }
}

fn parse_parity(s: &str) -> Result<Parity, String> {
    match s {
        "none" => Ok(Parity::None),
        "even" => Ok(Parity::Even),
        "odd" => Ok(Parity::Odd),
        _ => Err(format!("Unknown parity \"{s}\" (use none, even or odd).")),
    }
}

fn parse_stop_bits(n: u8) -> Result<StopBits, String> {
    match n {
        1 => Ok(StopBits::One),
        2 => Ok(StopBits::Two),
        _ => Err(format!("{n} stop bits is not supported (use 1 or 2).")),
    }
}

fn parse_flow(s: &str) -> Result<FlowControl, String> {
    match s {
        "none" => Ok(FlowControl::None),
        "hardware" => Ok(FlowControl::Hardware),
        "software" => Ok(FlowControl::Software),
        _ => Err(format!("Unknown flow control \"{s}\" (use none, hardware or software).")),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn serial_open(
    app: AppHandle,
    state: tauri::State<'_, Arc<SerialState>>,
    port: String,
    baud: u32,
    data_bits: u8,
    parity: String,
    stop_bits: u8,
    flow: String,
    dtr: bool,
    rts: bool,
) -> Result<u32, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if baud == 0 {
            return Err("The baud rate must be a positive number.".to_string());
        }
        let builder = serialport::new(&port, baud)
            .data_bits(parse_data_bits(data_bits)?)
            .parity(parse_parity(&parity)?)
            .stop_bits(parse_stop_bits(stop_bits)?)
            .flow_control(parse_flow(&flow)?)
            .timeout(READ_TIMEOUT);
        let mut sp = builder.open().map_err(|e| open_error(&port, e))?;
        // Hardware flow control drives RTS itself.
        if flow != "hardware" {
            let _ = sp.write_request_to_send(rts);
        }
        let _ = sp.write_data_terminal_ready(dtr);
        let reader = sp.try_clone().map_err(|e| format!("Could not open {port}: {e}"))?;
        let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let stop = Arc::new(AtomicBool::new(false));
        let handle = spawn_reader(app, state.clone(), id, reader, stop.clone());
        state.ports.lock().unwrap().insert(id, Port { name: port, port: sp, stop, reader: Some(handle) });
        Ok(id)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A plain sentence for the usual reasons a port does not open.
fn open_error(port: &str, e: serialport::Error) -> String {
    let exists = list_ports().map(|ps| ps.iter().any(|p| p.name.eq_ignore_ascii_case(port))).unwrap_or(true);
    if !exists {
        format!("{port} was not found. Is the board plugged in?")
    } else if matches!(e.kind(), serialport::ErrorKind::NoDevice) || e.to_string().to_lowercase().contains("denied") {
        format!("{port} is in use by another program (a terminal, another monitor or a flash tool).")
    } else {
        format!("Could not open {port}: {e}")
    }
}

fn spawn_reader(app: AppHandle, state: Arc<SerialState>, id: u32, mut port: Box<dyn SerialPort>, stop: Arc<AtomicBool>) -> JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        let mut since = Instant::now();
        let flush = |pending: &mut Vec<u8>| {
            if !pending.is_empty() {
                let _ = app.emit("serial://data", SerialData { id, data: std::mem::take(pending) });
            }
        };
        let error = loop {
            if stop.load(Ordering::SeqCst) {
                flush(&mut pending);
                return;
            }
            match port.read(&mut buf) {
                Ok(n) => {
                    if pending.is_empty() {
                        since = Instant::now();
                    }
                    pending.extend_from_slice(&buf[..n]);
                    if pending.len() >= 16 * 1024 || since.elapsed() >= BATCH {
                        flush(&mut pending);
                    }
                }
                Err(e) if e.kind() == ErrorKind::TimedOut || e.kind() == ErrorKind::Interrupted => flush(&mut pending),
                // The device went away (unplugged, board reset re-enumerating the USB port...).
                Err(e) => break e.to_string(),
            }
        };
        flush(&mut pending);
        if stop.load(Ordering::SeqCst) {
            return;
        }
        // Drop the port so it can be opened again when the device comes back.
        let dropped = state.ports.lock().unwrap().remove(&id);
        drop(dropped);
        let _ = app.emit("serial://closed", SerialClosed { id, error });
    })
}

#[tauri::command]
pub async fn serial_write(state: tauri::State<'_, Arc<SerialState>>, id: u32, data: Vec<u8>) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut ports = state.ports.lock().unwrap();
        let p = ports.get_mut(&id).ok_or("The serial port is not open.")?;
        // The write timeout is the short read timeout: keep writing until all bytes are out
        // (a slow baud rate or flow control), giving up only when nothing moves for 2 s.
        let mut rest = &data[..];
        let mut stalled = Instant::now();
        while !rest.is_empty() {
            match p.port.write(rest) {
                Ok(0) => {}
                Ok(n) => {
                    rest = &rest[n..];
                    stalled = Instant::now();
                }
                Err(e) if e.kind() == ErrorKind::TimedOut || e.kind() == ErrorKind::Interrupted => {}
                Err(e) => return Err(format!("Could not write to {}: {e}", p.name)),
            }
            if stalled.elapsed() > Duration::from_secs(2) {
                return Err(format!("{} does not accept data (flow control?).", p.name));
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Set DTR / RTS (boards wired for auto reset, or a manual reset pulse).
#[tauri::command]
pub fn serial_set_signals(state: tauri::State<'_, Arc<SerialState>>, id: u32, dtr: Option<bool>, rts: Option<bool>) -> Result<(), String> {
    let mut ports = state.ports.lock().unwrap();
    let p = ports.get_mut(&id).ok_or("The serial port is not open.")?;
    if let Some(v) = dtr {
        p.port.write_data_terminal_ready(v).map_err(|e| e.to_string())?;
    }
    if let Some(v) = rts {
        p.port.write_request_to_send(v).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn serial_close(state: tauri::State<'_, Arc<SerialState>>, id: u32) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let port = state.ports.lock().unwrap().remove(&id);
        if let Some(p) = port {
            close(p);
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// Stop the reader and wait for it, so the port can be opened again right away
/// (a flash tool on the same COM port, a reconnect).
fn close(mut p: Port) {
    p.stop.store(true, Ordering::SeqCst);
    if let Some(h) = p.reader.take() {
        let _ = h.join();
    }
}

/// Close all ports (on app exit / before an update).
pub fn close_all(state: &SerialState) {
    let ports: Vec<Port> = state.ports.lock().unwrap().drain().map(|(_, p)| p).collect();
    ports.into_iter().for_each(close);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_settings() {
        assert!(matches!(parse_data_bits(8), Ok(DataBits::Eight)));
        assert!(parse_data_bits(9).is_err());
        assert!(matches!(parse_parity("even"), Ok(Parity::Even)));
        assert!(parse_parity("mark").is_err());
        assert!(matches!(parse_stop_bits(2), Ok(StopBits::Two)));
        assert!(parse_stop_bits(3).is_err());
        assert!(matches!(parse_flow("hardware"), Ok(FlowControl::Hardware)));
        assert!(parse_flow("x").is_err());
    }

    #[test]
    fn sorts_ports_by_number() {
        let mut names = vec!["COM10", "COM3", "COM1"];
        names.sort_by_key(|n| port_sort_key(n));
        assert_eq!(names, ["COM1", "COM3", "COM10"]);
    }

    #[test]
    fn lists_ports() {
        // No port is needed: only checks that enumeration works on this machine.
        assert!(list_ports().is_ok());
    }

    #[test]
    fn missing_port_is_a_plain_error() {
        let Err(e) = serialport::new("COM250", 115200).open() else { panic!("COM250 should not exist") };
        assert_eq!(open_error("COM250", e), "COM250 was not found. Is the board plugged in?");
    }
}
