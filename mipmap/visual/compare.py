#!/usr/bin/env python3
"""Portable screenshot comparison CLI for T3 evidence directories.

Pairs screenshots by (journey, shot) across two evidence roots (or two flat
single-journey evidence directories), computes dimension and pixel metrics,
writes JSON + Markdown reports, and renders legible labeled contact sheets
with amplified difference overlays for human review.

Requires only Python 3.10+ and Pillow (PIL).
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import math
import pathlib
import sys
from typing import Any

from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageOps, ImageStat

STATUS_IDENTICAL = "identical"
STATUS_CHANGED = "changed"
STATUS_SIZE_MISMATCH = "size_mismatch"
STATUS_MISSING = "missing_in_candidate"
STATUS_EXTRA = "extra_in_candidate"

STATUS_ORDER = {
    STATUS_MISSING: 0,
    STATUS_EXTRA: 1,
    STATUS_SIZE_MISMATCH: 2,
    STATUS_CHANGED: 3,
    STATUS_IDENTICAL: 4,
}

STATUS_COLORS: dict[str, tuple[int, int, int]] = {
    STATUS_IDENTICAL: (22, 163, 74),
    STATUS_CHANGED: (220, 38, 38),
    STATUS_SIZE_MISMATCH: (217, 119, 6),
    STATUS_MISSING: (185, 28, 28),
    STATUS_EXTRA: (37, 99, 235),
}

STATUS_LABELS: dict[str, str] = {
    STATUS_IDENTICAL: "IDENTICAL",
    STATUS_CHANGED: "CHANGED",
    STATUS_SIZE_MISMATCH: "SIZE MISMATCH",
    STATUS_MISSING: "MISSING",
    STATUS_EXTRA: "EXTRA",
}

BG_COLOR = (17, 19, 24)
CARD_BG = (26, 30, 38)
HEADER_BG = (22, 26, 34)
BORDER_COLOR = (50, 58, 72)
TEXT_PRIMARY = (241, 245, 249)
TEXT_MUTED = (156, 163, 175)
FRAME_BG = (12, 14, 18)


@dataclasses.dataclass
class ShotResult:
    journey: str
    shot: str
    status: str
    baseline_path: str | None
    candidate_path: str | None
    baseline_size: tuple[int, int] | None
    candidate_size: tuple[int, int] | None
    compared_size: tuple[int, int] | None
    total_pixels: int | None
    nonzero_pixels: int | None
    changed_pixels: int | None
    changed_pct: float | None
    mean_abs_diff: float | None
    rms_diff: float | None
    max_channel_diff: int | None
    psnr_db: float | None
    diff_bbox: tuple[int, int, int, int] | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "journey": self.journey,
            "shot": self.shot,
            "status": self.status,
            "baseline_path": self.baseline_path,
            "candidate_path": self.candidate_path,
            "baseline_size": list(self.baseline_size) if self.baseline_size else None,
            "candidate_size": list(self.candidate_size) if self.candidate_size else None,
            "compared_size": list(self.compared_size) if self.compared_size else None,
            "total_pixels": self.total_pixels,
            "nonzero_pixels": self.nonzero_pixels,
            "changed_pixels": self.changed_pixels,
            "changed_pct": round(self.changed_pct, 6) if self.changed_pct is not None else None,
            "mean_abs_diff": round(self.mean_abs_diff, 4) if self.mean_abs_diff is not None else None,
            "rms_diff": round(self.rms_diff, 4) if self.rms_diff is not None else None,
            "max_channel_diff": self.max_channel_diff,
            "psnr_db": (
                None
                if self.psnr_db is None
                else ("inf" if math.isinf(self.psnr_db) else round(self.psnr_db, 2))
            ),
            "diff_bbox": list(self.diff_bbox) if self.diff_bbox else None,
        }


def is_ignored_dir(name: str) -> bool:
    return name == "logs" or name.endswith("-logs") or name.startswith(".")


def discover_shots(root: pathlib.Path, journey_filter: set[str] | None = None) -> dict[tuple[str, str], pathlib.Path]:
    """Discover PNG screenshots under an evidence root or single-journey directory."""
    shots: dict[tuple[str, str], pathlib.Path] = {}
    if not root.exists():
        raise FileNotFoundError(f"Evidence directory does not exist: {root}")
    if not root.is_dir():
        raise NotADirectoryError(f"Evidence path is not a directory: {root}")

    for png in sorted(root.rglob("*.png")):
        rel = png.relative_to(root)
        dir_parts = rel.parts[:-1]
        if any(is_ignored_dir(part) for part in dir_parts):
            continue
        if len(rel.parts) >= 2:
            journey = rel.parts[0]
            shot = "/".join(rel.parts[1:])[:-4]  # strip .png
        else:
            journey = "(root)"
            shot = rel.stem
        if journey_filter and journey not in journey_filter:
            continue
        shots[(journey, shot)] = png
    return shots


def pad_to_size(img: Image.Image, target_size: tuple[int, int]) -> Image.Image:
    if img.size == target_size:
        return img
    canvas = Image.new("RGBA", target_size, (0, 0, 0, 0))
    canvas.paste(img, (0, 0))
    return canvas


def build_diff_image(
    base_rgba: Image.Image,
    cand_rgba: Image.Image,
    max_diff_l: Image.Image,
    pixel_threshold: int,
    diff_bbox: tuple[int, int, int, int] | None,
    size_mismatch: bool,
    base_size: tuple[int, int],
    cand_size: tuple[int, int],
) -> Image.Image:
    """Create a legible visual diff image: dimmed baseline + vivid magenta diff overlay."""
    w, h = base_rgba.size
    # Dimmed grayscale background of baseline for spatial orientation.
    gray = ImageOps.grayscale(base_rgba.convert("RGB"))
    dim_gray = gray.point(lambda v: int(v * 0.28))
    out = Image.merge("RGB", (dim_gray, dim_gray, dim_gray))

    # Build highlight mask for changed pixels.
    if pixel_threshold > 0:
        mask = max_diff_l.point(lambda v: 0 if v <= pixel_threshold else min(255, 140 + v * 3))
    else:
        mask = max_diff_l.point(lambda v: 0 if v == 0 else min(255, 140 + v * 3))

    # Vivid magenta-red highlight layer for changed pixels.
    highlight = Image.new("RGB", (w, h), (255, 42, 109))
    out = Image.composite(highlight, out, mask)

    # For size mismatch, tint the non-overlapping region amber so resizing is obvious.
    if size_mismatch:
        overlap_w = min(base_size[0], cand_size[0])
        overlap_h = min(base_size[1], cand_size[1])
        amber = Image.new("RGB", (w, h), (245, 158, 11))
        region_mask = Image.new("L", (w, h), 140)
        draw_m = ImageDraw.Draw(region_mask)
        draw_m.rectangle((0, 0, overlap_w - 1, overlap_h - 1), fill=0)
        out = Image.composite(amber, out, region_mask)

    # Draw a crisp cyan bounding box around localized changes (< 85% of area).
    if diff_bbox is not None:
        x0, y0, x1, y1 = diff_bbox
        box_area = (x1 - x0) * (y1 - y0)
        if box_area < 0.85 * w * h:
            draw = ImageDraw.Draw(out)
            pad = max(2, min(w, h) // 250)
            bx0 = max(0, x0 - pad)
            by0 = max(0, y0 - pad)
            bx1 = min(w - 1, x1 + pad)
            by1 = min(h - 1, y1 + pad)
            thickness = max(2, min(w, h) // 400)
            draw.rectangle((bx0, by0, bx1, by1), outline=(56, 189, 248), width=thickness)

    return out


def compare_pair(
    journey: str,
    shot: str,
    base_path: pathlib.Path | None,
    cand_path: pathlib.Path | None,
    pixel_threshold: int,
    max_diff_pct: float,
) -> tuple[ShotResult, Image.Image | None]:
    """Compare one (journey, shot) pair and return (ShotResult, optional diff PIL Image)."""
    if base_path is None and cand_path is not None:
        with Image.open(cand_path) as im:
            csize = im.size
        return (
            ShotResult(
                journey=journey,
                shot=shot,
                status=STATUS_EXTRA,
                baseline_path=None,
                candidate_path=str(cand_path),
                baseline_size=None,
                candidate_size=csize,
                compared_size=None,
                total_pixels=csize[0] * csize[1],
                nonzero_pixels=None,
                changed_pixels=None,
                changed_pct=None,
                mean_abs_diff=None,
                rms_diff=None,
                max_channel_diff=None,
                psnr_db=None,
                diff_bbox=None,
            ),
            None,
        )

    if cand_path is None and base_path is not None:
        with Image.open(base_path) as im:
            bsize = im.size
        return (
            ShotResult(
                journey=journey,
                shot=shot,
                status=STATUS_MISSING,
                baseline_path=str(base_path),
                candidate_path=None,
                baseline_size=bsize,
                candidate_size=None,
                compared_size=None,
                total_pixels=bsize[0] * bsize[1],
                nonzero_pixels=None,
                changed_pixels=None,
                changed_pct=None,
                mean_abs_diff=None,
                rms_diff=None,
                max_channel_diff=None,
                psnr_db=None,
                diff_bbox=None,
            ),
            None,
        )

    assert base_path is not None and cand_path is not None
    with Image.open(base_path) as b_raw, Image.open(cand_path) as c_raw:
        base_size = b_raw.size
        cand_size = c_raw.size
        base_rgba = b_raw.convert("RGBA")
        cand_rgba = c_raw.convert("RGBA")

    size_mismatch = base_size != cand_size
    if not size_mismatch and base_rgba.tobytes() == cand_rgba.tobytes():
        total = base_size[0] * base_size[1]
        return (
            ShotResult(
                journey=journey,
                shot=shot,
                status=STATUS_IDENTICAL,
                baseline_path=str(base_path),
                candidate_path=str(cand_path),
                baseline_size=base_size,
                candidate_size=cand_size,
                compared_size=base_size,
                total_pixels=total,
                nonzero_pixels=0,
                changed_pixels=0,
                changed_pct=0.0,
                mean_abs_diff=0.0,
                rms_diff=0.0,
                max_channel_diff=0,
                psnr_db=math.inf,
                diff_bbox=None,
            ),
            None,
        )

    union_size = (max(base_size[0], cand_size[0]), max(base_size[1], cand_size[1]))
    base_cmp = pad_to_size(base_rgba, union_size)
    cand_cmp = pad_to_size(cand_rgba, union_size)

    diff = ImageChops.difference(base_cmp, cand_cmp)
    stat = ImageStat.Stat(diff)
    mean_abs_diff = sum(stat.mean[:3]) / 3.0
    rms_diff = math.sqrt(sum(r * r for r in stat.rms[:3]) / 3.0)
    max_channel_diff = max(hi for (_, hi) in stat.extrema)
    psnr_db = math.inf if rms_diff == 0.0 else 20.0 * math.log10(255.0 / rms_diff)

    r, g, b, a = diff.split()
    max_diff_l = ImageChops.lighter(ImageChops.lighter(r, g), ImageChops.lighter(b, a))
    hist = max_diff_l.histogram()
    total_pixels = union_size[0] * union_size[1]
    nonzero_pixels = total_pixels - hist[0]
    changed_pixels = sum(hist[pixel_threshold + 1 :]) if pixel_threshold < 255 else 0
    changed_pct = (changed_pixels / total_pixels) * 100.0 if total_pixels > 0 else 0.0

    if changed_pixels == 0:
        diff_bbox = None
    elif pixel_threshold == 0:
        diff_bbox = max_diff_l.getbbox()
    else:
        mask = max_diff_l.point(lambda v: 255 if v > pixel_threshold else 0)
        diff_bbox = mask.getbbox()

    if size_mismatch:
        status = STATUS_SIZE_MISMATCH
    elif changed_pixels > 0 and changed_pct > max_diff_pct:
        status = STATUS_CHANGED
    else:
        status = STATUS_IDENTICAL

    diff_img = build_diff_image(
        base_cmp,
        cand_cmp,
        max_diff_l,
        pixel_threshold,
        diff_bbox,
        size_mismatch,
        base_size,
        cand_size,
    )

    return (
        ShotResult(
            journey=journey,
            shot=shot,
            status=status,
            baseline_path=str(base_path),
            candidate_path=str(cand_path),
            baseline_size=base_size,
            candidate_size=cand_size,
            compared_size=union_size,
            total_pixels=total_pixels,
            nonzero_pixels=nonzero_pixels,
            changed_pixels=changed_pixels,
            changed_pct=changed_pct,
            mean_abs_diff=mean_abs_diff,
            rms_diff=rms_diff,
            max_channel_diff=max_channel_diff,
            psnr_db=psnr_db,
            diff_bbox=diff_bbox,
        ),
        diff_img,
    )


def load_font(size: int, mono: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = (
        [
            "/System/Library/Fonts/SFNSMono.ttf",
            "/System/Library/Fonts/Menlo.ttc",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
        ]
        if mono
        else [
            "/System/Library/Fonts/Helvetica.ttc",
            "/System/Library/Fonts/Supplemental/Arial.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        ]
    )
    for path in candidates:
        if pathlib.Path(path).exists():
            try:
                return ImageFont.truetype(path, size=size)
            except OSError:
                continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def fit_thumbnail(img: Image.Image, max_w: int, max_h: int) -> Image.Image:
    rgb = img.convert("RGB")
    w, h = rgb.size
    scale = min(max_w / w, max_h / h)
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    resized = rgb.resize((nw, nh), Image.Resampling.LANCZOS)
    frame = Image.new("RGB", (max_w, max_h), FRAME_BG)
    frame.paste(resized, ((max_w - nw) // 2, (max_h - nh) // 2))
    draw = ImageDraw.Draw(frame)
    draw.rectangle((0, 0, max_w - 1, max_h - 1), outline=BORDER_COLOR, width=1)
    return frame


def make_placeholder(
    max_w: int,
    max_h: int,
    title: str,
    subtitle: str,
    accent: tuple[int, int, int],
    font_title: Any,
    font_sub: Any,
) -> Image.Image:
    frame = Image.new("RGB", (max_w, max_h), FRAME_BG)
    draw = ImageDraw.Draw(frame)
    # Subtle diagonal stripe background.
    for x in range(-max_h, max_w, 28):
        draw.line((x, 0, x + max_h, max_h), fill=(22, 26, 34), width=2)
    draw.rectangle((0, 0, max_w - 1, max_h - 1), outline=accent, width=2)
    tb = draw.textbbox((0, 0), title, font=font_title)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    sb = draw.textbbox((0, 0), subtitle, font=font_sub)
    sw, sh = sb[2] - sb[0], sb[3] - sb[1]
    cy = max_h // 2
    draw.text(((max_w - tw) // 2, cy - th - 4), title, fill=accent, font=font_title)
    draw.text(((max_w - sw) // 2, cy + 6), subtitle, fill=TEXT_MUTED, font=font_sub)
    return frame


def format_size(size: tuple[int, int] | None) -> str:
    return f"{size[0]}x{size[1]}" if size else "—"


def format_metrics_line(r: ShotResult) -> str:
    if r.status == STATUS_MISSING:
        return f"dim: {format_size(r.baseline_size)} -> missing"
    if r.status == STATUS_EXTRA:
        return f"dim: missing -> {format_size(r.candidate_size)}"
    dim = (
        format_size(r.baseline_size)
        if r.baseline_size == r.candidate_size
        else f"{format_size(r.baseline_size)} -> {format_size(r.candidate_size)}"
    )
    if r.status == STATUS_IDENTICAL and r.changed_pixels == 0:
        return f"dim: {dim}  |  changed: 0 px (0.000%)  |  RMS: 0.00  |  maxΔ: 0"
    psnr_str = "inf" if (r.psnr_db is None or math.isinf(r.psnr_db)) else f"{r.psnr_db:.1f}dB"
    bbox_str = (
        f"bbox:{r.diff_bbox[0]},{r.diff_bbox[1]}-{r.diff_bbox[2]},{r.diff_bbox[3]}"
        if r.diff_bbox
        else "bbox:—"
    )
    return (
        f"dim: {dim}  |  changed: {r.changed_pixels:,} px ({r.changed_pct:.3f}%)  |  "
        f"RMS: {r.rms_diff:.2f}  |  maxΔ: {r.max_channel_diff}  |  PSNR: {psnr_str}  |  {bbox_str}"
    )


def render_contact_sheet(
    title: str,
    subtitle: str,
    rows: list[tuple[ShotResult, Image.Image | None]],
    out_path: pathlib.Path,
    baseline_label: str,
    candidate_label: str,
    thumb_w: int,
) -> None:
    thumb_h = int(round(thumb_w * 0.68))
    pad = 16
    col_gap = 12
    row_header_h = 52
    row_card_h = row_header_h + thumb_h + pad
    row_gap = 14
    sheet_header_h = 74
    col_header_h = 30

    sheet_w = pad * 2 + thumb_w * 3 + col_gap * 2 + 24
    sheet_h = sheet_header_h + col_header_h + pad + len(rows) * row_card_h + max(0, len(rows) - 1) * row_gap + pad

    sheet = Image.new("RGB", (sheet_w, sheet_h), BG_COLOR)
    draw = ImageDraw.Draw(sheet)

    font_h1 = load_font(22, mono=False)
    font_h2 = load_font(14, mono=True)
    font_col = load_font(14, mono=False)
    font_shot = load_font(16, mono=False)
    font_badge = load_font(12, mono=True)
    font_meta = load_font(13, mono=True)
    font_ph_title = load_font(18, mono=False)
    font_ph_sub = load_font(13, mono=True)

    # Top header banner.
    draw.rectangle((0, 0, sheet_w, sheet_header_h), fill=HEADER_BG)
    draw.line((0, sheet_header_h, sheet_w, sheet_header_h), fill=BORDER_COLOR, width=1)
    draw.text((pad + 12, 12), title, fill=TEXT_PRIMARY, font=font_h1)
    draw.text((pad + 12, 42), subtitle, fill=TEXT_MUTED, font=font_h2)

    # Column headers.
    col_y = sheet_header_h + 8
    col_xs = [pad + 12, pad + 12 + thumb_w + col_gap, pad + 12 + (thumb_w + col_gap) * 2]
    col_titles = [
        f"BASELINE: {baseline_label}",
        f"CANDIDATE: {candidate_label}",
        "DIFF (dimmed baseline + magenta changes / amber size delta)",
    ]
    for cx, ctitle in zip(col_xs, col_titles):
        draw.text((cx, col_y), ctitle, fill=TEXT_MUTED, font=font_col)

    y = sheet_header_h + col_header_h + pad
    for r, diff_img in rows:
        card_x0 = pad
        card_x1 = sheet_w - pad
        card_y0 = y
        card_y1 = y + row_card_h
        draw.rounded_rectangle(
            (card_x0, card_y0, card_x1, card_y1),
            radius=8,
            fill=CARD_BG,
            outline=BORDER_COLOR,
            width=1,
        )

        # Status badge.
        badge_text = STATUS_LABELS[r.status]
        badge_color = STATUS_COLORS[r.status]
        bb = draw.textbbox((0, 0), badge_text, font=font_badge)
        bw = bb[2] - bb[0] + 16
        bh = bb[3] - bb[1] + 8
        bx0 = card_x0 + 12
        by0 = card_y0 + 10
        draw.rounded_rectangle((bx0, by0, bx0 + bw, by0 + bh), radius=4, fill=badge_color)
        draw.text((bx0 + 8, by0 + 3), badge_text, fill=(255, 255, 255), font=font_badge)

        # Shot name & metrics.
        shot_label = f"{r.journey} / {r.shot}"
        draw.text((bx0 + bw + 12, by0 + 1), shot_label, fill=TEXT_PRIMARY, font=font_shot)
        draw.text((bx0, by0 + bh + 6), format_metrics_line(r), fill=TEXT_MUTED, font=font_meta)

        panel_y = card_y0 + row_header_h

        # Panel 1: Baseline.
        if r.baseline_path:
            with Image.open(r.baseline_path) as im:
                p1 = fit_thumbnail(im, thumb_w, thumb_h)
        else:
            p1 = make_placeholder(
                thumb_w, thumb_h, "MISSING IN BASELINE", "Extra shot in candidate", STATUS_COLORS[STATUS_EXTRA], font_ph_title, font_ph_sub
            )
        sheet.paste(p1, (col_xs[0], panel_y))

        # Panel 2: Candidate.
        if r.candidate_path:
            if r.status == STATUS_IDENTICAL and r.changed_pixels == 0 and r.baseline_path:
                p2 = p1
            else:
                with Image.open(r.candidate_path) as im:
                    p2 = fit_thumbnail(im, thumb_w, thumb_h)
        else:
            p2 = make_placeholder(
                thumb_w, thumb_h, "MISSING IN CANDIDATE", "Present only in baseline", STATUS_COLORS[STATUS_MISSING], font_ph_title, font_ph_sub
            )
        sheet.paste(p2, (col_xs[1], panel_y))

        # Panel 3: Diff.
        if diff_img is not None:
            p3 = fit_thumbnail(diff_img, thumb_w, thumb_h)
        elif r.status == STATUS_IDENTICAL:
            p3 = make_placeholder(
                thumb_w, thumb_h, "IDENTICAL (0 DIFF)", f"{format_size(r.baseline_size)} — exact pixel match", STATUS_COLORS[STATUS_IDENTICAL], font_ph_title, font_ph_sub
            )
        elif r.status == STATUS_MISSING:
            p3 = make_placeholder(
                thumb_w, thumb_h, "MISSING IN CANDIDATE", f"Baseline was {format_size(r.baseline_size)}", STATUS_COLORS[STATUS_MISSING], font_ph_title, font_ph_sub
            )
        else:
            p3 = make_placeholder(
                thumb_w, thumb_h, "EXTRA IN CANDIDATE", f"Candidate is {format_size(r.candidate_size)}", STATUS_COLORS[STATUS_EXTRA], font_ph_title, font_ph_sub
            )
        sheet.paste(p3, (col_xs[2], panel_y))

        y += row_card_h + row_gap

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, format="PNG", compress_level=1)


def write_markdown_report(
    out_path: pathlib.Path,
    summary: dict[str, Any],
    results: list[ShotResult],
    sheet_files: list[str],
    baseline_dir: pathlib.Path,
    candidate_dir: pathlib.Path,
) -> None:
    counts = summary["counts"]
    lines: list[str] = [
        "# Visual Comparison Report",
        "",
        f"- **Baseline:** `{baseline_dir}`",
        f"- **Candidate:** `{candidate_dir}`",
        f"- **Total pairs:** {summary['total_shots']} across {summary['total_journeys']} journeys",
        f"- **Pixel threshold:** {summary['pixel_threshold']} | **Max diff %:** {summary['max_diff_pct']}",
        "",
        "## Summary",
        "",
        "| Status | Count |",
        "| --- | ---: |",
        f"| Identical | {counts[STATUS_IDENTICAL]} |",
        f"| Changed | {counts[STATUS_CHANGED]} |",
        f"| Size mismatch | {counts[STATUS_SIZE_MISMATCH]} |",
        f"| Missing in candidate | {counts[STATUS_MISSING]} |",
        f"| Extra in candidate | {counts[STATUS_EXTRA]} |",
        "",
    ]

    mismatches = [r for r in results if r.status != STATUS_IDENTICAL]
    if mismatches:
        lines.extend(
            [
                "## Mismatches & Differences",
                "",
                "| Journey | Shot | Status | Baseline Dim | Candidate Dim | Changed px | Changed % | RMS | Max Δ | BBox |",
                "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |",
            ]
        )
        for r in mismatches:
            cpx = f"{r.changed_pixels:,}" if r.changed_pixels is not None else "—"
            cpct = f"{r.changed_pct:.3f}%" if r.changed_pct is not None else "—"
            rms = f"{r.rms_diff:.2f}" if r.rms_diff is not None else "—"
            md = str(r.max_channel_diff) if r.max_channel_diff is not None else "—"
            bbox = (
                f"{r.diff_bbox[0]},{r.diff_bbox[1]}-{r.diff_bbox[2]},{r.diff_bbox[3]}"
                if r.diff_bbox
                else "—"
            )
            lines.append(
                f"| `{r.journey}` | `{r.shot}` | **{STATUS_LABELS[r.status]}** | "
                f"{format_size(r.baseline_size)} | {format_size(r.candidate_size)} | "
                f"{cpx} | {cpct} | {rms} | {md} | {bbox} |"
            )
        lines.append("")
    else:
        lines.extend(["## Mismatches & Differences", "", "None — all paired shots are identical.", ""])

    lines.extend(["## Per-Journey Summary", "", "| Journey | Total | Identical | Changed | Size Mismatch | Missing | Extra |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |"])
    for jname, jcounts in summary["journeys"].items():
        lines.append(
            f"| `{jname}` | {jcounts['total']} | {jcounts[STATUS_IDENTICAL]} | {jcounts[STATUS_CHANGED]} | "
            f"{jcounts[STATUS_SIZE_MISMATCH]} | {jcounts[STATUS_MISSING]} | {jcounts[STATUS_EXTRA]} |"
        )
    lines.append("")

    if sheet_files:
        lines.extend(["## Contact Sheets", ""])
        for sf in sheet_files:
            lines.append(f"- `{sf}`")
        lines.append("")

    out_path.write_text("\n".join(lines), encoding="utf-8")


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Compare screenshot evidence directories by journey and shot, producing metrics and labeled contact sheets."
    )
    parser.add_argument("baseline", type=pathlib.Path, help="Baseline (reference) evidence root directory")
    parser.add_argument("candidate", type=pathlib.Path, help="Candidate evidence root directory")
    parser.add_argument(
        "-o",
        "--out",
        type=pathlib.Path,
        default=pathlib.Path("visual-report"),
        help="Output directory for report.json, report.md, and contact sheets (default: ./visual-report)",
    )
    parser.add_argument("--baseline-label", type=str, default=None, help="Display label for baseline column")
    parser.add_argument("--candidate-label", type=str, default=None, help="Display label for candidate column")
    parser.add_argument(
        "--pixel-threshold",
        type=int,
        default=0,
        help="Per-channel delta (0-255) above which a pixel counts as changed (default: 0)",
    )
    parser.add_argument(
        "--max-diff-pct",
        type=float,
        default=0.0,
        help="Percentage of changed pixels above which a same-size pair is marked changed (default: 0.0)",
    )
    parser.add_argument(
        "--thumb-width",
        type=int,
        default=560,
        help="Thumbnail width per panel in contact sheets (default: 560)",
    )
    parser.add_argument(
        "--rows-per-sheet",
        type=int,
        default=8,
        help="Maximum rows per contact sheet page (default: 8)",
    )
    parser.add_argument(
        "--only-diffs",
        action="store_true",
        help="Only render contact sheets for non-identical shots (skip all-identical journey sheets)",
    )
    parser.add_argument(
        "--journey",
        action="append",
        default=None,
        help="Filter to a specific journey name (repeatable)",
    )
    parser.add_argument(
        "--fail-on-diff",
        action="store_true",
        help="Exit with code 1 if any shot is changed, size-mismatched, missing, or extra",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    baseline_dir = args.baseline.resolve()
    candidate_dir = args.candidate.resolve()
    out_dir = args.out.resolve()
    baseline_label = args.baseline_label or baseline_dir.name
    candidate_label = args.candidate_label or candidate_dir.name
    journey_filter = set(args.journey) if args.journey else None

    if not (0 <= args.pixel_threshold <= 255):
        print("Error: --pixel-threshold must be between 0 and 255", file=sys.stderr)
        return 2
    if args.rows_per_sheet < 1:
        print("Error: --rows-per-sheet must be >= 1", file=sys.stderr)
        return 2

    try:
        base_shots = discover_shots(baseline_dir, journey_filter)
        cand_shots = discover_shots(candidate_dir, journey_filter)
    except OSError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2

    all_keys = sorted(set(base_shots.keys()) | set(cand_shots.keys()))
    out_dir.mkdir(parents=True, exist_ok=True)
    sheets_dir = out_dir / "sheets"
    sheets_dir.mkdir(parents=True, exist_ok=True)

    results: list[ShotResult] = []
    by_journey: dict[str, list[tuple[ShotResult, Image.Image | None]]] = {}
    mismatch_rows: list[tuple[ShotResult, Image.Image | None]] = []

    for journey, shot in all_keys:
        res, diff_img = compare_pair(
            journey=journey,
            shot=shot,
            base_path=base_shots.get((journey, shot)),
            cand_path=cand_shots.get((journey, shot)),
            pixel_threshold=args.pixel_threshold,
            max_diff_pct=args.max_diff_pct,
        )
        results.append(res)
        by_journey.setdefault(journey, []).append((res, diff_img))
        if res.status != STATUS_IDENTICAL:
            mismatch_rows.append((res, diff_img))

    counts = {
        STATUS_IDENTICAL: 0,
        STATUS_CHANGED: 0,
        STATUS_SIZE_MISMATCH: 0,
        STATUS_MISSING: 0,
        STATUS_EXTRA: 0,
    }
    journey_summary: dict[str, dict[str, int]] = {}
    for r in results:
        counts[r.status] += 1
        js = journey_summary.setdefault(
            r.journey,
            {
                "total": 0,
                STATUS_IDENTICAL: 0,
                STATUS_CHANGED: 0,
                STATUS_SIZE_MISMATCH: 0,
                STATUS_MISSING: 0,
                STATUS_EXTRA: 0,
            },
        )
        js["total"] += 1
        js[r.status] += 1

    sheet_files: list[str] = []

    # Dedicated mismatches overview sheet(s), ordered by severity then journey/shot.
    if mismatch_rows:
        ordered_mismatches = sorted(
            mismatch_rows, key=lambda pair: (STATUS_ORDER[pair[0].status], pair[0].journey, pair[0].shot)
        )
        pages = math.ceil(len(ordered_mismatches) / args.rows_per_sheet)
        for p in range(pages):
            chunk = ordered_mismatches[p * args.rows_per_sheet : (p + 1) * args.rows_per_sheet]
            fname = "mismatches.png" if pages == 1 else f"mismatches-{p + 1:02d}.png"
            spath = sheets_dir / fname
            page_note = f" (page {p + 1}/{pages})" if pages > 1 else ""
            render_contact_sheet(
                title=f"All Mismatches & Differences{page_note}",
                subtitle=(
                    f"{len(ordered_mismatches)} non-identical of {len(results)} shots  |  "
                    f"changed:{counts[STATUS_CHANGED]}  size:{counts[STATUS_SIZE_MISMATCH]}  "
                    f"missing:{counts[STATUS_MISSING]}  extra:{counts[STATUS_EXTRA]}"
                ),
                rows=chunk,
                out_path=spath,
                baseline_label=baseline_label,
                candidate_label=candidate_label,
                thumb_w=args.thumb_width,
            )
            sheet_files.append(f"sheets/{fname}")

    # Per-journey contact sheets.
    for journey, jrows in sorted(by_journey.items()):
        rows_to_render = [row for row in jrows if row[0].status != STATUS_IDENTICAL] if args.only_diffs else jrows
        if not rows_to_render:
            continue
        safe_journey = journey.replace("/", "_").replace("(", "").replace(")", "")
        pages = math.ceil(len(rows_to_render) / args.rows_per_sheet)
        js = journey_summary[journey]
        for p in range(pages):
            chunk = rows_to_render[p * args.rows_per_sheet : (p + 1) * args.rows_per_sheet]
            fname = f"{safe_journey}.png" if pages == 1 else f"{safe_journey}-{p + 1:02d}.png"
            spath = sheets_dir / fname
            page_note = f" (page {p + 1}/{pages})" if pages > 1 else ""
            render_contact_sheet(
                title=f"Journey: {journey}{page_note}",
                subtitle=(
                    f"total:{js['total']}  identical:{js[STATUS_IDENTICAL]}  "
                    f"changed:{js[STATUS_CHANGED]}  size:{js[STATUS_SIZE_MISMATCH]}  "
                    f"missing:{js[STATUS_MISSING]}  extra:{js[STATUS_EXTRA]}"
                ),
                rows=chunk,
                out_path=spath,
                baseline_label=baseline_label,
                candidate_label=candidate_label,
                thumb_w=args.thumb_width,
            )
            sheet_files.append(f"sheets/{fname}")

    summary = {
        "baseline": str(baseline_dir),
        "candidate": str(candidate_dir),
        "baseline_label": baseline_label,
        "candidate_label": candidate_label,
        "pixel_threshold": args.pixel_threshold,
        "max_diff_pct": args.max_diff_pct,
        "total_journeys": len(by_journey),
        "total_shots": len(results),
        "mismatch_count": len(mismatch_rows),
        "counts": counts,
        "journeys": journey_summary,
        "sheets": sheet_files,
        "shots": [r.to_dict() for r in results],
    }

    (out_dir / "report.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    write_markdown_report(out_dir / "report.md", summary, results, sheet_files, baseline_dir, candidate_dir)

    print(
        f"Compared {len(results)} shots across {len(by_journey)} journeys: "
        f"identical={counts[STATUS_IDENTICAL]} changed={counts[STATUS_CHANGED]} "
        f"size_mismatch={counts[STATUS_SIZE_MISMATCH]} missing={counts[STATUS_MISSING]} "
        f"extra={counts[STATUS_EXTRA]}"
    )
    print(f"Report: {out_dir / 'report.md'} ({len(sheet_files)} contact sheet(s) in {sheets_dir})")

    if args.fail_on_diff and mismatch_rows:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
