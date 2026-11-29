use anyhow::{Context, Result, ensure};
use reqwest::{Url, blocking::Client, redirect::Policy};
use ring::signature::{ED25519, UnparsedPublicKey};
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::windows::fs::OpenOptionsExt,
    path::Path,
    time::Duration,
};

const RELEASE: &str = "https://api.github.com/repos/disjukr/rieul.app/releases/latest";
const ASSETS: &str = "https://github.com/disjukr/rieul.app/releases/download";
const MSI: &str = "rieul-windows-desktop.msi";
const MANIFEST: &str = "rieul-windows-update.json";
const SIGNATURE: &str = "rieul-windows-update.sig";
const MAX_METADATA: u64 = 64 * 1024;
const MAX_MSI: u64 = 256 * 1024 * 1024;
const KEY: Option<&str> = option_env!("RIEUL_WINDOWS_UPDATE_PUBLIC_KEY");

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    schema: u32,
    version: String,
    length: u64,
    sha256: String,
}

pub fn public_key() -> Result<[u8; 32]> {
    let mut key = [0; 32];
    hex::decode_to_slice(
        KEY.context("Windows update signing key is not configured")?,
        &mut key,
    )
    .context("invalid Windows update signing key")?;
    Ok(key)
}

pub fn stable_version(text: &str) -> Result<Version> {
    let version = Version::parse(text)?;
    ensure!(
        version.pre.is_empty() && version.build.is_empty(),
        "not a stable desktop version"
    );
    ensure!(
        version.major <= 255 && version.minor <= 255 && version.patch <= 65535,
        "version does not fit Windows Installer"
    );
    Ok(version)
}

fn allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default() == Some(443)
        && matches!(
            url.host_str(),
            Some(
                "api.github.com"
                    | "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
            )
        )
}

fn client() -> Result<Client> {
    Ok(Client::builder()
        .https_only(true)
        .no_proxy()
        .user_agent("rieul-windows-updater/1")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(600))
        .redirect(Policy::custom(|attempt| {
            if attempt.previous().len() < 5 && allowed(attempt.url()) {
                attempt.follow()
            } else {
                attempt.error("unapproved Windows update redirect")
            }
        }))
        .build()?)
}

fn metadata(client: &Client, url: &str) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    client
        .get(url)
        .timeout(Duration::from_secs(30))
        .send()?
        .error_for_status()?
        .take(MAX_METADATA + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_METADATA,
        "Windows update metadata is too large"
    );
    Ok(bytes)
}

fn verify_manifest(bytes: &[u8], signature: &[u8], key: &[u8; 32]) -> Result<Manifest> {
    let signature = hex::decode(std::str::from_utf8(signature)?.trim())?;
    UnparsedPublicKey::new(&ED25519, key)
        .verify(bytes, &signature)
        .map_err(|_| anyhow::anyhow!("invalid Windows update manifest signature"))?;
    let manifest: Manifest = serde_json::from_slice(bytes)?;
    ensure!(
        manifest.schema == 1 && (1..=MAX_MSI).contains(&manifest.length),
        "unsupported Windows update manifest"
    );
    stable_version(&manifest.version)?;
    ensure!(
        manifest.sha256.len() == 64 && manifest.sha256.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid MSI digest"
    );
    Ok(manifest)
}

pub fn latest() -> Result<Option<Version>> {
    let release: Release = serde_json::from_slice(&metadata(&client()?, RELEASE)?)?;
    if release.draft || release.prerelease {
        return Ok(None);
    }
    let Some(version) = release.tag_name.strip_prefix("desktop-") else {
        return Ok(None);
    };
    Ok(Some(stable_version(version)?))
}

pub fn download(version: &Version, stage: &Path) -> Result<()> {
    let key = public_key()?;
    let client = client()?;
    let base = format!("{ASSETS}/desktop-{version}");
    let manifest_bytes = metadata(&client, &format!("{base}/{MANIFEST}"))?;
    let signature = metadata(&client, &format!("{base}/{SIGNATURE}"))?;
    let manifest = verify_manifest(&manifest_bytes, &signature, &key)?;
    ensure!(
        manifest.version == version.to_string(),
        "signed MSI does not match the release tag"
    );

    let response = client
        .get(format!("{base}/{MSI}"))
        .send()?
        .error_for_status()?;
    ensure!(
        response
            .content_length()
            .is_none_or(|length| length == manifest.length),
        "unexpected MSI size"
    );
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(msi_path(stage))?;
    let length = std::io::copy(&mut response.take(manifest.length + 1), &mut file)?;
    ensure!(length == manifest.length, "unexpected MSI size");
    file.flush()?;
    file.sync_all()?;
    std::fs::write(stage.join(MANIFEST), manifest_bytes)?;
    std::fs::write(stage.join(SIGNATURE), signature)?;
    Ok(())
}

pub fn msi_path(stage: &Path) -> std::path::PathBuf {
    stage.join(MSI)
}

pub fn verify(stage: &Path, current: &Version) -> Result<(Version, File)> {
    let bytes = std::fs::read(stage.join(MANIFEST))?;
    let signature = std::fs::read(stage.join(SIGNATURE))?;
    ensure!(
        bytes.len() as u64 <= MAX_METADATA && signature.len() as u64 <= MAX_METADATA,
        "oversized staged metadata"
    );
    let manifest = verify_manifest(&bytes, &signature, &public_key()?)?;
    let version = stable_version(&manifest.version)?;
    ensure!(
        version > *current,
        "Windows update would not advance the installed version"
    );
    let file = OpenOptions::new()
        .read(true)
        .share_mode(windows::Win32::Storage::FileSystem::FILE_SHARE_READ.0)
        .open(msi_path(stage))?;
    verify_msi(&manifest, &file)?;
    Ok((version, file))
}

fn verify_msi(manifest: &Manifest, mut file: &File) -> Result<()> {
    ensure!(
        file.metadata()?.len() == manifest.length,
        "staged MSI size mismatch"
    );
    let mut hash = Sha256::new();
    std::io::copy(&mut (&mut file).take(MAX_MSI + 1), &mut hash)?;
    ensure!(
        hex::encode(hash.finalize()).eq_ignore_ascii_case(&manifest.sha256),
        "staged MSI digest mismatch"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    #[test]
    fn signature_binds_the_exact_manifest_bytes() {
        let signer = Ed25519KeyPair::from_seed_unchecked(&[11; 32]).unwrap();
        let key = signer.public_key().as_ref().try_into().unwrap();
        let bytes = br#"{"schema":1,"version":"1.2.3","length":123,"sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}"#;
        let signature = hex::encode(signer.sign(bytes).as_ref());
        assert!(verify_manifest(bytes, signature.as_bytes(), key).is_ok());
        assert!(verify_manifest(&bytes[..bytes.len() - 1], signature.as_bytes(), key).is_err());
        assert!(verify_manifest(bytes, signature.as_bytes(), &[0; 32]).is_err());
    }

    #[test]
    fn rejects_non_stable_versions_and_unapproved_downloads() {
        for value in [
            "1.2.3-local.1",
            "1.2.3+other",
            "1.2.3/escape",
            "256.1.2",
            "1.2.65536",
        ] {
            assert!(stable_version(value).is_err());
        }
        assert!(stable_version("1.2.3").is_ok());
        for value in [
            "https://github.com.test/",
            "http://github.com/",
            "https://github.com:8443/",
            "https://user@github.com/",
        ] {
            assert!(!allowed(&value.parse().unwrap()));
        }
    }

    #[test]
    fn rejects_tampered_msi_even_when_its_size_matches() {
        let bytes = b"fixture MSI bytes";
        let manifest = Manifest {
            schema: 1,
            version: "1.2.3".into(),
            length: bytes.len() as u64,
            sha256: hex::encode(Sha256::digest(bytes)),
        };
        let directory = tempfile::tempdir().unwrap();
        let path = msi_path(directory.path());
        std::fs::write(&path, bytes).unwrap();
        verify_msi(&manifest, &File::open(&path).unwrap()).unwrap();
        std::fs::write(&path, b"fixture msi bytes").unwrap();
        assert!(verify_msi(&manifest, &File::open(&path).unwrap()).is_err());
    }
}
