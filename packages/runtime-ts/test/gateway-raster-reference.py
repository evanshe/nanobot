"""Generate synthetic rasters and independently decode TS outputs with actual Pillow."""
import base64
import io
import json
import struct
import sys
import tempfile
import zlib
from pathlib import Path

from PIL import Image, ImageOps, PngImagePlugin

from nanobot.webui.background import save_background


def pixels(image):
    return getattr(image, "get_flattened_data", image.getdata)()


def fixtures():
    source = Image.new("RGB", (3, 2))
    source.putdata([(255, 0, 0), (0, 255, 0), (0, 0, 255), (20, 40, 60), (80, 100, 120), (140, 160, 180)])
    result = []

    def add(name, image, format_name, **options):
        output = io.BytesIO()
        image.save(output, format=format_name, **options)
        data = output.getvalue()
        with Image.open(io.BytesIO(data)) as opened:
            opened.load()
            clean = ImageOps.exif_transpose(opened)
            clean = clean.convert("RGBA" if "A" in clean.getbands() or "transparency" in clean.info else "RGB")
            result.append({"name": name, "mime": {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp"}[format_name], "data": base64.b64encode(data).decode(), "size": list(clean.size), "mode": clean.mode, "pixels": list(pixels(clean))})

    text = PngImagePlugin.PngInfo()
    text.add_text("private", "SYNTH_PNG_METADATA_PRIVATE")
    add("rgb-png", source, "PNG", pnginfo=text)
    alpha = source.convert("RGBA")
    alpha.putalpha(Image.frombytes("L", source.size, bytes([0, 64, 128, 192, 240, 255])))
    add("alpha-png", alpha, "PNG")
    add("gray-png", source.convert("L"), "PNG")
    gray16 = Image.frombytes("I;16", source.size, struct.pack("<6H", 0, 1, 254, 255, 1000, 65535))
    add("gray16-png", gray16, "PNG")
    palette = source.quantize(colors=8)
    add("palette-png", palette, "PNG", transparency=0)
    exif = Image.Exif()
    exif[274] = 6
    exif[270] = "SYNTH_EXIF_METADATA_PRIVATE"
    add("oriented-jpeg", source, "JPEG", quality=95, exif=exif)
    add("cmyk-jpeg", source.convert("CMYK"), "JPEG", quality=95)
    add("lossless-webp", alpha, "WEBP", lossless=True, exif=exif)
    animations = []
    for format_name in ("PNG", "WEBP"):
        output = io.BytesIO()
        source.save(output, format=format_name, save_all=True, append_images=[Image.new("RGB", source.size, "white")], duration=[100, 100], loop=0)
        animations.append({"mime": "image/png" if format_name == "PNG" else "image/webp", "data": base64.b64encode(output.getvalue()).decode()})

    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))

    bomb = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 100000, 100000, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"\0\0\0\0")) + chunk(b"IEND", b"")
    return result, animations, base64.b64encode(bomb).decode()


args = json.load(sys.stdin)
cases, animations, bomb = fixtures()
if args.get("action") == "stored":
    with tempfile.TemporaryDirectory(dir=args["directory"]) as temporary:
        directory = Path(temporary)
        for item in cases:
            save_background(directory, base64.b64decode(item["data"]), item["mime"])
            item["stored"] = base64.b64encode((directory / "background.png").read_bytes()).decode()
    print(json.dumps({"cases": cases}))
elif args.get("action") == "check":
    checked = []
    for expected, encoded in zip(cases, args["outputs"], strict=True):
        data = base64.b64decode(encoded)
        assert b"SYNTH_PNG_METADATA_PRIVATE" not in data and b"SYNTH_EXIF_METADATA_PRIVATE" not in data
        with Image.open(io.BytesIO(data)) as image:
            assert image.format == "PNG" and getattr(image, "n_frames", 1) == 1
            image.load()
            assert list(image.size) == expected["size"] and image.mode == expected["mode"], (expected["name"], image.size, image.mode)
            assert not any(key in image.info for key in ("exif", "icc_profile", "XML:com.adobe.xmp"))
            for actual, reference in zip(pixels(image), expected["pixels"], strict=True):
                if image.mode == "RGBA":
                    assert actual[3] == reference[3]
                    assert all(abs(a * actual[3] - b * reference[3]) <= 255 for a, b in zip(actual[:3], reference[:3], strict=True)), expected["name"]
                else:
                    assert all(abs(a - b) <= 3 for a, b in zip(actual, reference, strict=True)), (expected["name"], actual, reference)
        checked.append(expected["name"])
    print(json.dumps({"checked": checked}))
else:
    print(json.dumps({"cases": cases, "animations": animations, "bomb": bomb}))
