// Host-side USB only. usbmuxd assigns a new connection ID on every attachment.
use idevice::{
    IdeviceService, RsdService,
    core_device::hid::{ButtonState, IndigoHidClient},
    core_device_proxy::CoreDeviceProxy,
    lockdown::LockdownClient,
    rsd::RsdHandshake,
    usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection, UsbmuxdDevice},
};
use std::{
    error::Error,
    process::{ExitCode, Stdio},
    time::Duration,
};
use tokio::{
    process::Command,
    time::{sleep, timeout},
};

type Failure = Box<dyn Error>;
const SECOND: Duration = Duration::from_secs(1);

async fn attached() -> Result<Vec<UsbmuxdDevice>, Failure> {
    let mut mux = UsbmuxdConnection::default().await?;
    let devices = mux.get_devices().await?;
    Ok(devices
        .into_iter()
        .filter(|d| d.connection_type == Connection::Usb)
        .collect())
}

async fn hold(serial: &str, id: u32) -> Result<ExitCode, Failure> {
    let device = attached()
        .await?
        .into_iter()
        .find(|d| d.udid == serial && d.device_id == id)
        .ok_or("USB device disconnected")?;
    let provider = device.to_provider(UsbmuxdAddr::default(), "Device Deck");
    let product = timeout(8 * SECOND, async {
        LockdownClient::connect(&provider)
            .await?
            .get_value(Some("ProductType"), None)
            .await
    })
    .await??;
    let product = product
        .as_string()
        .ok_or("Apple product type unavailable")?;
    if !product.starts_with("iPhone") && !product.starts_with("iPad") {
        return Ok(ExitCode::from(64));
    }
    // Xcode prepares developer services using the Mac's existing device pairing.
    let _ = timeout(
        15 * SECOND,
        Command::new("/usr/bin/xcrun")
            .args([
                "devicectl",
                "device",
                "info",
                "ddiServices",
                "--device",
                serial,
                "--timeout",
                "12",
                "--quiet",
            ])
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status(),
    )
    .await;
    let (_adapter, mut hid) = timeout(15 * SECOND, async {
        let proxy = CoreDeviceProxy::connect(&provider).await?;
        let port = proxy.tunnel_info().server_rsd_port;
        let mut adapter = proxy.create_software_tunnel()?.to_async_handle();
        let stream = adapter.connect(port).await?;
        let mut handshake = RsdHandshake::new(stream).await?;
        let hid = IndigoHidClient::connect_rsd(&mut adapter, &mut handshake).await?;
        Ok::<_, Failure>((adapter, hid))
    })
    .await??;
    loop {
        // USB HID Consumer page, AC Idle Keep Alive. No touch or text input.
        timeout(5 * SECOND, hid.send_button(0x0c, 0x02b0, ButtonState::Down)).await??;
        sleep(Duration::from_millis(80)).await;
        timeout(5 * SECOND, hid.send_button(0x0c, 0x02b0, ButtonState::Up)).await??;
        sleep(3 * SECOND).await;
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<ExitCode, Failure> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [list] if list == "list" => {
            for d in timeout(4 * SECOND, attached()).await?? {
                println!("{} {}", d.device_id, d.udid);
            }
            Ok(ExitCode::SUCCESS)
        }
        [command, serial, id] if command == "hold" => {
            let id = id.parse()?;
            // The daemon keeps stdin open. Even SIGKILL of the daemon releases the USB tunnel.
            std::thread::spawn(|| {
                let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
                std::process::exit(0);
            });
            hold(serial, id).await
        }
        _ => Err("expected list or hold UDID CONNECTION_ID".into()),
    }
}
