//! Parse a small, static subset. Only re-serialized elements and typed attributes
//! reach the database. In particular there is no CSS, script, use or href.
use super::{invalid, too_large, ImageResult};
use roxmltree::{Document, Node, ParsingOptions};
use std::collections::HashSet;
use svgtypes::{Color, Length, LengthUnit, NumberListParser, PathParser, Transform};
use xmlwriter::{Indent, Options, XmlWriter};

const NS: &str = "http://www.w3.org/2000/svg";
const MAX_NODES: u32 = 2048;
const MAX_COMMANDS: usize = 4096;
const MAX_DEPTH: usize = 24;

pub(super) fn sanitize(data: &[u8]) -> ImageResult<Vec<u8>> {
    let text = std::str::from_utf8(data).map_err(|_| invalid("SVG must be UTF-8."))?;
    let doc = Document::parse_with_options(
        text,
        ParsingOptions {
            allow_dtd: false,
            nodes_limit: MAX_NODES,
            ..Default::default()
        },
    )
    .map_err(|_| invalid("Expected a static SVG document without a DTD."))?;
    let root = doc.root_element();
    if !root.has_tag_name("svg") || doc.descendants().any(|node| node.is_pi()) {
        return Err(invalid("Expected an SVG without processing instructions."));
    }
    let view_box = root.attribute("viewBox").unwrap_or_default();
    if !numbers(view_box, 4, 4) || view_box.parse::<svgtypes::ViewBox>().is_err() {
        return Err(invalid(
            "SVG needs a viewBox with positive width and height.",
        ));
    }
    let mut gradients = HashSet::new();
    let mut ids = HashSet::new();
    for element in doc.descendants().filter(Node::is_element) {
        if let Some(id) = element.attribute("id") {
            if id.is_empty()
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
                || !ids.insert(id)
            {
                return Err(invalid("SVG IDs must be simple and unique."));
            }
            if matches!(
                element.tag_name().name(),
                "linearGradient" | "radialGradient"
            ) {
                gradients.insert(id);
            }
        }
    }
    let mut writer = XmlWriter::new(Options {
        indent: Indent::None,
        ..Default::default()
    });
    let mut budget = Budget::default();
    write_node(root, &mut writer, &gradients, &mut budget)?;
    if budget.shapes == 0 {
        return Err(invalid("SVG must contain a path or shape."));
    }
    Ok(writer.end_document().into_bytes())
}

#[derive(Default)]
struct Budget {
    commands: usize,
    shapes: usize,
}

fn write_node(
    node: Node<'_, '_>,
    writer: &mut XmlWriter,
    gradients: &HashSet<&str>,
    budget: &mut Budget,
) -> ImageResult<()> {
    if node.is_text()
        && !node.text().unwrap_or_default().trim().is_empty()
        && !node
            .parent_element()
            .is_some_and(|p| matches!(p.tag_name().name(), "title" | "desc"))
    {
        return Err(invalid(
            "SVG text is unsupported. Convert it to paths first.",
        ));
    }
    if !node.is_element() {
        return Ok(());
    }
    if node.ancestors().count() > MAX_DEPTH {
        return Err(too_large("SVG is nested too deeply."));
    }
    let tag = node.tag_name().name();
    if node.tag_name().namespace().is_some_and(|ns| ns != NS)
        || node
            .parent_element()
            .is_some_and(|parent| !allowed_child(parent.tag_name().name(), tag))
    {
        return Err(invalid(
            "SVG contains an unsupported element. Use static paths or shapes.",
        ));
    }
    if matches!(tag, "title" | "desc")
        && node.attributes().len() == 0
        && !node.children().any(|n| n.is_element())
    {
        return Ok(());
    }
    if matches!(tag, "title" | "desc") {
        return Err(invalid("SVG descriptions may only contain plain text."));
    }
    if matches!(
        tag,
        "rect" | "circle" | "ellipse" | "line" | "polyline" | "polygon" | "path"
    ) {
        budget.shapes += 1;
    }
    if tag == "path" && !node.has_attribute("d") {
        return Err(invalid("SVG paths must include path data."));
    }
    writer.start_element(tag);
    if tag == "svg" {
        writer.write_attribute("xmlns", NS);
    }
    for attr in node.attributes() {
        let key = attr.name();
        let value = attr.value().trim();
        // Accept only literal, typed values. XML entities have already been decoded.
        if attr.namespace().is_some()
            || value.is_empty()
            || value.contains(['&', '<', '>', '"', '\'', '\\'])
        {
            return Err(invalid("Unsupported SVG attribute value."));
        }
        if key == "d" && tag == "path" {
            let before = budget.commands;
            for segment in PathParser::from(value) {
                segment.map_err(|_| invalid("Invalid SVG path data."))?;
                budget.commands += 1;
                if budget.commands > MAX_COMMANDS {
                    return Err(too_large("SVG contains too many path commands."));
                }
            }
            if before == budget.commands {
                return Err(invalid("Empty SVG path."));
            }
        } else if !allowed_attribute(tag, key, value, gradients) {
            return Err(invalid(
                "Unsupported SVG attribute. Use paths, shapes, fills, strokes or local gradients.",
            ));
        }
        writer.write_attribute(key, value);
    }
    for child in node.children() {
        write_node(child, writer, gradients, budget)?;
    }
    writer.end_element();
    Ok(())
}

fn allowed_child(parent: &str, child: &str) -> bool {
    match parent {
        "svg" | "g" => matches!(
            child,
            "g" | "defs"
                | "path"
                | "rect"
                | "circle"
                | "ellipse"
                | "line"
                | "polyline"
                | "polygon"
                | "linearGradient"
                | "radialGradient"
                | "title"
                | "desc"
        ),
        "defs" => matches!(child, "linearGradient" | "radialGradient"),
        "linearGradient" | "radialGradient" => child == "stop",
        _ => false,
    }
}

fn numbers(value: &str, min: usize, max: usize) -> bool {
    let mut count = 0;
    for number in NumberListParser::from(value) {
        count += 1;
        if count > max || number.is_err() {
            return false;
        }
    }
    count >= min
}

fn length(value: &str, signed: bool) -> bool {
    value.parse::<Length>().is_ok_and(|l| {
        matches!(
            l.unit,
            LengthUnit::None | LengthUnit::Px | LengthUnit::Percent
        ) && (signed || l.number >= 0.0)
    })
}

fn allowed_attribute(tag: &str, key: &str, value: &str, gradients: &HashSet<&str>) -> bool {
    let gradient = matches!(tag, "linearGradient" | "radialGradient");
    match key {
        "id" => true,              // checked for uniqueness and syntax above
        "viewBox" => tag == "svg", // checked on the root
        "version" => tag == "svg" && matches!(value, "1.0" | "1.1" | "2.0"),
        "preserveAspectRatio" => tag == "svg" && value.parse::<svgtypes::AspectRatio>().is_ok(),
        "transform" | "gradientTransform" => value
            .parse::<Transform>()
            .is_ok_and(|t| [t.a, t.b, t.c, t.d, t.e, t.f].iter().all(|v| v.is_finite())),
        "fill" | "stroke" => {
            matches!(value, "none" | "currentColor")
                || value.parse::<Color>().is_ok()
                || value
                    .strip_prefix("url(#")
                    .and_then(|v| v.strip_suffix(')'))
                    .is_some_and(|id| gradients.contains(id))
        }
        "color" | "stop-color" => value == "currentColor" || value.parse::<Color>().is_ok(),
        "fill-rule" | "clip-rule" => matches!(value, "nonzero" | "evenodd"),
        "stroke-linecap" => matches!(value, "round" | "square" | "butt"),
        "stroke-linejoin" => matches!(value, "round" | "miter" | "bevel"),
        "stroke-dasharray" => value == "none" || numbers(value, 1, 64),
        "stroke-miterlimit" | "stroke-width" | "r" | "rx" | "ry" | "width" | "height" => {
            length(value, false)
        }
        "stroke-dashoffset" | "x" | "y" | "x1" | "x2" | "y1" | "y2" | "cx" | "cy" | "fx" | "fy" => {
            length(value, true)
        }
        "opacity" | "fill-opacity" | "stroke-opacity" | "stop-opacity" | "offset" => {
            value.parse::<Length>().is_ok_and(|l| match l.unit {
                LengthUnit::None => (0.0..=1.0).contains(&l.number),
                LengthUnit::Percent => (0.0..=100.0).contains(&l.number),
                _ => false,
            })
        }
        "points" => {
            matches!(tag, "polyline" | "polygon")
                && numbers(value, 4, MAX_COMMANDS * 2)
                && NumberListParser::from(value).count() % 2 == 0
        }
        "gradientUnits" => gradient && matches!(value, "userSpaceOnUse" | "objectBoundingBox"),
        "spreadMethod" => gradient && matches!(value, "pad" | "reflect" | "repeat"),
        _ => false,
    }
}
