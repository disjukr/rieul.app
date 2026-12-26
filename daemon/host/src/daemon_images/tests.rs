use super::*;
use image::{DynamicImage, ImageFormat};
use std::io::Cursor;
use std::sync::Arc;
use DaemonImageKind::{Icon, Photo, Unspecified};

fn memory() -> DaemonImages {
    DaemonImages::in_memory().unwrap()
}

fn change(
    kind: DaemonImageKind,
    revision: Option<&str>,
    image: Option<DaemonImage>,
) -> SetDaemonImageReq {
    SetDaemonImageReq {
        kind,
        expected_revision: revision.map(String::from),
        change: match image {
            Some(image) => DaemonImageChange::Replace { image },
            None => DaemonImageChange::Clear,
        },
    }
}

fn get(kind: DaemonImageKind, revision: &str) -> GetDaemonImageReq {
    GetDaemonImageReq {
        kind,
        revision: revision.into(),
    }
}

fn svg(fill: &str) -> DaemonImage {
    DaemonImage::Svg {
        data: format!(
            r#"<svg viewBox="0 0 16 16"><rect width="16" height="16" fill="{fill}"/></svg>"#
        )
        .into_bytes(),
    }
}

fn pixels(width: u32, height: u32, format: ImageFormat) -> DaemonImage {
    let mut data = Cursor::new(Vec::new());
    DynamicImage::new_rgb8(width, height)
        .write_to(&mut data, format)
        .unwrap();
    let data = data.into_inner();
    match format {
        ImageFormat::Png => DaemonImage::Png { data },
        ImageFormat::Jpeg => DaemonImage::Jpeg { data },
        _ => unreachable!(),
    }
}

#[test]
fn built_in_and_gradients_are_valid_static_vectors() {
    let gradient = br##"<svg viewBox="0 0 10 20" xmlns="http://www.w3.org/2000/svg">
        <title>My icon</title>
        <defs><linearGradient id="g"><stop offset="0%" stop-color="#fe9922"/><stop offset="1" stop-color="blue"/></linearGradient></defs>
        <g transform="translate(1,2)"><path fill="url(#g)" d="M0 0H10V20Z" /></g></svg>"##;
    for svg in [
        &include_bytes!("../../assets/icons/macos.svg")[..],
        include_bytes!("../../assets/icons/windows.svg"),
        include_bytes!("../../assets/icons/generic.svg"),
        gradient,
    ] {
        let bytes = svg::sanitize(svg).unwrap();
        assert_eq!(svg::sanitize(&bytes).unwrap(), bytes);
        assert!(!String::from_utf8(bytes).unwrap().contains("title"));
    }
}

#[test]
fn rejects_unsafe_or_unbounded_svg() {
    for text in [
        r#"<svg viewBox="0 0 1 1"><script>alert(1)</script></svg>"#,
        r#"<svg viewBox="0 0 1 1"><rect onload="foo"/></svg>"#,
        r#"<svg viewBox="0 0 1 1"><rect style="fill:red"/></svg>"#,
        r#"<svg viewBox="0 0 1 1"><rect fill="url(https://example.com/a)"/></svg>"#,
        r#"<svg viewBox="0 0 1 1"><image href="file:///foo"/></svg>"#,
        r#"<svg viewBox="0 0 1 1"><rect fill="url(#missing)"/></svg>"#,
        r#"<svg viewBox="0 0 1 1"><rect><animate/></rect></svg>"#,
        r#"<svg viewBox="0 0 1 1"><title><script/></title><rect/></svg>"#,
        r#"<svg viewBox="0 0 1 1"><path d="M bad path"/></svg>"#,
        r#"<svg viewBox="0 0 1e999 1"><rect/></svg>"#,
        r#"<svg viewBox="0 0 0 1"><rect/></svg>"#,
        r#"<svg><rect/></svg>"#,
        r#"<?xml-stylesheet href="file:///bad"?><svg viewBox="0 0 1 1"><rect/></svg>"#,
        r#"<!DOCTYPE svg><svg viewBox="0 0 1 1"><rect/></svg>"#,
        r#"<!DOCTYPE svg [<!ENTITY x "123">]><svg viewBox="0 0 1 1"><rect/></svg>"#,
    ] {
        assert!(svg::sanitize(text.as_bytes()).is_err(), "{text}");
    }
    for text in [
        format!(
            r#"<svg viewBox="0 0 1 1">{}<rect/>{}</svg>"#,
            "<g>".repeat(30),
            "</g>".repeat(30)
        ),
        format!(
            r#"<svg viewBox="0 0 1 1"><path d="M1 1 {}"/></svg>"#,
            "Z".repeat(4100)
        ),
        format!(r#"<svg viewBox="0 0 1 1">{}</svg>"#, "<rect/>".repeat(2100)),
    ] {
        assert!(svg::sanitize(text.as_bytes()).is_err());
    }
}

#[test]
fn image_edits_are_independent_of_the_rollback_protected_database() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("rieul.yaml");
    let state = dir.path().join("daemon-state.sqlite3");
    let previous = crate::state_db::DaemonStateDb::open(&state).unwrap();
    let version = previous.schema_version().unwrap();
    drop(previous);
    let original = std::fs::read(&state).unwrap();
    let images = DaemonImages::open(&config).unwrap();
    let current = images.subscribe().borrow().clone();
    images
        .set(change(
            Icon,
            Some(&current.icon_revision),
            Some(svg("blue")),
        ))
        .unwrap();
    drop(images);
    let restored = DaemonImages::open(&config).unwrap();
    assert!(!restored.subscribe().borrow().icon_is_built_in);
    assert_eq!(std::fs::read(&state).unwrap(), original);
    assert_eq!(
        crate::state_db::DaemonStateDb::open(&state)
            .unwrap()
            .schema_version()
            .unwrap(),
        version
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file = std::fs::metadata(dir.path().join("daemon-images.sqlite3")).unwrap();
        assert_eq!(file.permissions().mode() & 0o077, 0);
    }
}

#[cfg(unix)]
#[test]
fn parent_aliases_work_but_the_image_database_cannot_be_a_symlink() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("real");
    let alias = dir.path().join("alias");
    std::fs::create_dir(&folder).unwrap();
    symlink(&folder, &alias).unwrap();
    let config = alias.join("custom.yaml");
    drop(DaemonImages::open(&config).unwrap());
    let file = folder.join("daemon-images.sqlite3");
    let target = folder.join("other.sqlite3");
    std::fs::rename(&file, &target).unwrap();
    symlink(&target, &file).unwrap();
    assert!(DaemonImages::open(&config).is_err());
}

#[test]
fn a_newer_image_schema_is_never_reinitialized() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("daemon-images.sqlite3");
    Connection::open(&path)
        .unwrap()
        .pragma_update(None, "user_version", 2)
        .unwrap();
    assert!(DaemonImages::open(&dir.path().join("rieul.yaml")).is_err());
    let version: i32 = Connection::open(&path)
        .unwrap()
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 2);
}

#[test]
fn rejects_truncated_rasters() {
    for (kind, mut image) in [
        (Icon, pixels(4, 4, ImageFormat::Png)),
        (Photo, pixels(16, 8, ImageFormat::Jpeg)),
    ] {
        match &mut image {
            DaemonImage::Png { data } => data.truncate(data.len() - 12),
            DaemonImage::Jpeg { data } => data.truncate(data.len() - 2),
            _ => unreachable!(),
        }
        assert!(
            matches!(
                validation::validate(kind, image, false),
                Err(DaemonImageError::Invalid { .. })
            ),
            "{kind:?}"
        );
    }
}

#[test]
fn changes_are_profile_scoped_persistent_and_independent() {
    let dir = tempfile::tempdir().unwrap();
    let open =
        |profile: &str| DaemonImages::open(&dir.path().join(format!("{profile}.yaml"))).unwrap();
    let db = open("one");
    let mut events = db.subscribe();
    let default = events.borrow_and_update().clone();
    assert!(default.icon_is_built_in && default.photo_revision.is_none());
    let initial = get(Icon, &default.icon_revision);
    assert_eq!(
        db.get(initial.clone()).unwrap(),
        DaemonImage::Svg {
            data: BUILT_IN.to_vec()
        }
    );
    db.set(change(Icon, Some(&default.icon_revision), None))
        .unwrap();
    db.set(change(Photo, None, None)).unwrap();
    assert!(!events.has_changed().unwrap());
    db.set(change(Icon, Some(&default.icon_revision), Some(svg("red"))))
        .unwrap();
    assert!(events.has_changed().unwrap());
    let custom = events.borrow_and_update().clone();
    assert!(!custom.icon_is_built_in);
    assert!(matches!(
        db.get(initial),
        Err(DaemonImageError::Conflict { .. })
    ));
    assert!(matches!(
        db.set(change(Icon, Some(&default.icon_revision), None)),
        Err(DaemonImageError::Conflict { .. })
    ));
    let mut photo = pixels(32, 16, ImageFormat::Jpeg);
    if let DaemonImage::Jpeg { data } = &mut photo {
        data.splice(2..2, [0xff, 0xfe, 0, 5, b'G', b'P', b'S']);
    }
    db.set(change(Photo, None, Some(photo))).unwrap();
    let both = events.borrow_and_update().clone();
    assert_eq!(both.icon_revision, custom.icon_revision);
    let photo = get(Photo, both.photo_revision.as_deref().unwrap());
    let stored = db.get(photo.clone()).unwrap();
    assert!(!parts(&stored).1.windows(3).any(|s| s == b"GPS"));
    assert_eq!(*open("two").subscribe().borrow(), default);
    drop(db);
    let db = open("one");
    assert_eq!(*db.subscribe().borrow(), both);
    assert!(matches!(
        db.get(get(Icon, &custom.icon_revision)),
        Ok(DaemonImage::Svg { .. })
    ));
    db.set(change(
        Icon,
        Some(&both.icon_revision),
        Some(pixels(128, 128, ImageFormat::Png)),
    ))
    .unwrap();
    drop(db);
    let db = open("one");
    let png = db.subscribe().borrow().clone();
    assert!(matches!(
        db.get(get(Icon, &png.icon_revision)),
        Ok(DaemonImage::Png { .. })
    ));
    db.set(change(Icon, Some(&png.icon_revision), None))
        .unwrap();
    assert_eq!(db.get(photo.clone()).unwrap(), stored);
    assert!(matches!(
        db.set(change(Photo, None, None)),
        Err(DaemonImageError::Conflict { .. })
    ));
    db.set(change(Photo, both.photo_revision.as_deref(), None))
        .unwrap();
    assert!(matches!(
        db.get(photo),
        Err(DaemonImageError::Conflict { .. })
    ));
    assert_eq!(*open("one").subscribe().borrow(), default);
}

#[test]
fn bad_requests_and_failed_commits_preserve_the_last_good_image() {
    let db = memory();
    let events = db.subscribe();
    let token = events.borrow().icon_revision.clone();
    db.set(change(Icon, Some(&token), Some(svg("blue"))))
        .unwrap();
    let mut events = db.subscribe();
    let rev = events.borrow_and_update().icon_revision.clone();
    let image = db.get(get(Icon, &rev)).unwrap();
    for req in [
        SetDaemonImageReq::default(),
        change(Icon, None, None),
        change(Icon, Some(""), None),
        change(Icon, Some(&"a".repeat(129)), None),
        change(Icon, Some(&rev), Some(DaemonImage::default())),
        change(Icon, Some(&rev), Some(svg("url(https://example.org)"))),
        change(Icon, Some(&rev), Some(pixels(1, 2, ImageFormat::Png))),
        change(Icon, Some(&rev), Some(pixels(1, 1, ImageFormat::Jpeg))),
        change(Photo, None, Some(svg("red"))),
        change(
            Photo,
            None,
            Some(DaemonImage::Jpeg {
                data: b"not a JPEG".to_vec(),
            }),
        ),
    ] {
        assert!(matches!(db.set(req), Err(DaemonImageError::Invalid { .. })));
    }
    for req in [
        get(Unspecified, &rev),
        get(Icon, ""),
        get(Photo, &"x".repeat(129)),
    ] {
        assert!(matches!(db.get(req), Err(DaemonImageError::Invalid { .. })));
    }
    for req in [
        change(
            Icon,
            Some(&rev),
            Some(DaemonImage::Svg {
                data: vec![0; 65537],
            }),
        ),
        change(Icon, Some(&rev), Some(pixels(129, 129, ImageFormat::Png))),
        change(Photo, None, Some(pixels(1601, 1, ImageFormat::Jpeg))),
        change(
            Photo,
            None,
            Some(DaemonImage::Jpeg {
                data: vec![0; 1048577],
            }),
        ),
    ] {
        assert!(matches!(
            db.set(req),
            Err(DaemonImageError::TooLarge { .. })
        ));
    }
    db.db
        .lock()
        .unwrap()
        .execute_batch("PRAGMA query_only = ON;")
        .unwrap();
    assert!(matches!(
        db.set(change(Icon, Some(&rev), None)),
        Err(DaemonImageError::Failed { .. })
    ));
    assert!(!events.has_changed().unwrap());
    assert_eq!(db.get(get(Icon, &rev)).unwrap(), image);
}

#[test]
fn only_one_writer_wins_and_invalid_rows_revert_to_the_default() {
    let db = Arc::new(memory());
    let initial = db.subscribe().borrow().clone();
    let writers = ["red", "blue"].map(|color| {
        let db = db.clone();
        let request = change(Icon, Some(&initial.icon_revision), Some(svg(color)));
        std::thread::spawn(move || db.set(request))
    });
    let results = writers.map(|writer| writer.join().unwrap());
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| matches!(r, Err(DaemonImageError::Conflict { .. })))
            .count(),
        1
    );
    let rev = db.subscribe().borrow().icon_revision.clone();
    db.db
        .lock()
        .unwrap()
        .execute("UPDATE daemon_images SET data = X'01'", [])
        .unwrap();
    assert!(matches!(
        db.get(get(Icon, &rev)),
        Err(DaemonImageError::Conflict { .. })
    ));
    assert_eq!(*db.subscribe().borrow(), initial);

    // SQLite TEXT affinity still accepts BLOBs. A damaged revision must
    // not prevent the next daemon start or a later replacement.
    let db = Arc::try_unwrap(db).ok().unwrap().db.into_inner().unwrap();
    db.execute("UPDATE daemon_images SET revision = X'ff'", [])
        .unwrap();
    let db = DaemonImages::new(db, "test".into()).unwrap();
    assert_eq!(*db.subscribe().borrow(), initial);
    db.set(change(
        Icon,
        Some(&initial.icon_revision),
        Some(svg("green")),
    ))
    .unwrap();
    assert!(!db.subscribe().borrow().icon_is_built_in);
}
