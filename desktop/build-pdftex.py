"""Prepare the private Windows x64 pdfLaTeX tree. Packaging tool only (Python 3.11+).
It never installs a TeX distribution, uses the system PATH for TeX, or reads papers.
Only files matching the locked SHA-256/SHA-512 digests are ever unpacked.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile

HERE = Path(__file__).resolve().parent
LOCK = json.loads((HERE / "pdftex.lock.json").read_text(encoding="utf-8"))
CTAN = ("https://mirrors.mit.edu/CTAN/", "https://mirrors.tuna.tsinghua.edu.cn/CTAN/",
        "https://ctan.math.illinois.edu/", "https://mirrors.rit.edu/CTAN/")
VERSION = LOCK["version"]
ARCHIVE = LOCK["archive"]


def digest(file: Path, algorithm="sha256"):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, algorithm).hexdigest()


def assets():
    yield ARCHIVE, LOCK["digest"], [f"https://github.com/nwind/hjfy-pdflatex/releases/download/v{VERSION}/{ARCHIVE}"]
    for name, expected in LOCK["fonts"].items():
        family = "Serif" if "Serif" in name else "Sans"
        suffix = "LICENSE" if name.endswith(".txt") else "OTF/SimplifiedChinese/" + name
        yield name, expected, [f"https://raw.githubusercontent.com/notofonts/noto-cjk/{LOCK['noto']}/{family}/{suffix}"]
    for name, item in LOCK["packages"].items():
        filename = name + ".tar.xz"
        yield filename, item["sha512"], [host + "systems/texlive/tlnet/archive/" + filename for host in CTAN]


def obtain(folder: Path, spec, offline: bool):
    name, expected, urls = spec
    path = folder / name
    algorithm = "sha512" if len(expected) == 128 else "sha256"
    if path.is_file():
        if digest(path, algorithm) != expected:
            raise ValueError("Digest mismatch: " + name)
        return
    if not offline:
        with tempfile.TemporaryDirectory(dir=folder) as temp:
            tmp = Path(temp) / name
            for url in urls:
                try:
                    with urllib.request.urlopen(url, timeout=60) as source, tmp.open("wb") as target:
                        if not source.url.startswith("https://"):
                            continue
                        while chunk := source.read(1 << 18):
                            target.write(chunk)
                            if target.tell() > 96 << 20:
                                raise ValueError("Oversized dependency")
                    if digest(tmp, algorithm) == expected:
                        os.replace(tmp, path)
                        return
                except (OSError, ValueError):
                    pass
    raise ValueError(f"Missing pinned dependency {name}. Use the matching release's pdfTeX support source archive.")


def source_bundle(archive: Path, folder: Path):
    """Import only the exact named, individually pinned inputs. Never extract all."""
    with zipfile.ZipFile(archive) as src:
        for name, _, _ in assets():
            if (folder / name).is_file():
                continue
            entry = src.getinfo("inputs/" + name)
            if entry.file_size > 96 << 20:
                raise ValueError(name)
            with src.open(entry) as raw, (folder / name).open("xb") as out:
                shutil.copyfileobj(raw, out)


def put(path: Path, data: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        if path.read_bytes() != data:
            raise ValueError("Conflicting package files: " + str(path))
    else:
        path.write_bytes(data)


def unpack(root: Path, package: Path):
    tools = {"bibtex.exe", "kpathsealibw64.dll", "msvcr100.dll", "kpsewhich.exe",
             "pdfinfo.exe", "pdftoppm.exe", "pdftotext.exe"}
    with tarfile.open(package, "r:xz") as ar:
        for entry in ar:
            if not entry.isfile():
                continue
            name = entry.name.removeprefix("texmf-dist/")
            if ":" in name or "\\" in name or ".." in PurePosixPath(name).parts or name.startswith("/"):
                raise ValueError(name)
            if name.startswith("bin/windows/") and name[12:] in tools:
                file = root / name
            elif name.startswith("tlpkg/tlgs/"):
                # Only the command-line EPS converter and its data files.
                if name.endswith((".lib", ".exe")) and name != "tlpkg/tlgs/bin/gswin64c.exe":
                    continue
                file = root / name
            elif name.startswith(("fonts/", "tex/", "dvips/", "bibtex/", "makeindex/", "web2c/")):
                if name.lower().endswith((".cmd", ".exe", ".dll", ".bat", ".ps1", ".py", ".pl", ".sh", ".jar", ".lua", ".vbs")):
                    continue
                if name.startswith(("fonts/opentype/", "fonts/truetype/", "fonts/afm/")):
                    continue
                file = root / "texmf-dist" / name
            else:
                continue
            put(file, ar.extractfile(entry).read())


def text(file: Path, data: str):
    put(file, data.encode("utf-8"))


def indexes(tree: Path):
    rows = ["% ls-R -- filename database for kpathsea; do not change this line."]
    for directory, folders, files in os.walk(tree):
        folders.sort()
        rel = Path(directory).relative_to(tree).as_posix()
        rows.extend(("", ("." if rel == "." else "./" + rel) + ":"))
        rows.extend(sorted(folders + files))
    (tree / "ls-R").write_bytes(("\n".join(rows) + "\n").encode("utf-8"))


def configuration(root: Path):
    dist = root / "texmf-dist"
    var = root / "texmf-var"
    text(root / "texmf.cnf", """% arXiv Reader private TeX tree
TEXMFLOCAL = $TEXMFROOT/texmf-local
TEXMFHOME = $TEXMFLOCAL
TEXMFVAR = $TEXMFSYSVAR
TEXMFCONFIG = $TEXMFSYSCONFIG
TEXMF = {$TEXMFHOME,!!$TEXMFSYSVAR,!!$TEXMFDIST}
TEXMFDBS = {!!$TEXMFSYSVAR,!!$TEXMFDIST}
openin_any = p
openout_any = p
shell_escape = f
parse_first_line = f
max_print_line = 900
""")
    text(var / "tex/generic/config/language.dat", """english hyphen.tex
=usenglish
=USenglish
=american
dumylang dumyhyph.tex
nohyphenation zerohyph.tex
ukenglish loadhyph-en-gb.tex
=british
=UKenglish
usenglishmax loadhyph-en-us.tex
french loadhyph-fr.tex
=patois
=francais
""")
    maps = {file.name: file for file in sorted((dist / "fonts/map").rglob("*.map"))}
    required = sorted({m for pkg in LOCK["packages"].values() for m in pkg.get("maps", [])})
    # Keep the embedded Base-35 font mappings ahead of duplicate aliases.
    combined = {}
    for name in ["ps2pk35.map", *required]:
        for row in maps[name].read_bytes().splitlines():
            row = row.strip()
            if row and row[:1] not in b"%#;*":
                combined.setdefault(row.split(None, 1)[0], row)
    put(var / "fonts/map/pdftex/updmap/pdftex.map", b"\n".join(combined.values()) + b"\n")
    indexes(dist)
    indexes(var)



def bitmap_fonts(cache: Path, root: Path, work: Path, env: dict):
    # Some traditional math fonts ship METAFONT sources only. Prepare common
    # sizes here so the reader never has to run mktexpk or execute a paper's
    # .mf files. Neither of the two build tools goes in the installed tree.
    for name in ["metafont", "metafont.windows", "mfware.windows"]:
        with tarfile.open(cache / (name + ".tar.xz"), "r:xz") as ar:
            for entry in ar:
                if not entry.isfile():
                    continue
                path = entry.name.removeprefix("texmf-dist/")
                if path.startswith("metafont/") or path in ("bin/windows/mf-nowin.exe", "bin/windows/gftopk.exe"):
                    put(work / PurePosixPath(path).name, ar.extractfile(entry).read())

    def run(*args):
        p = subprocess.run([work / args[0], *args[1:]], cwd=work, env=env, stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=45,
                           creationflags=subprocess.CREATE_NO_WINDOW)
        if p.returncode:
            raise ValueError("Failed to prepare font: " + str(args) + "\n" + p.stdout[-500:].decode("utf8", "replace"))

    env = dict(env, MFBASES=".", MFINPUTS=".;../texmf-dist/fonts/source//")
    run("mf-nowin.exe", "-ini", "-interaction=nonstopmode", "-jobname=mf", "mf.ini")
    scales = (420, 480, 540, 600, 657, 720, 864)
    requests = {name: scales for name in ("ifsym10", "ifsymb10", "ifgeo10", "ifwea10", "astrosym", "bbm10", "bbmbx10", "cmttb10", "bbding10")}
    requests.update({f"bbm{i}": (600, 657, 720) for i in (5, 6, 7, 8, 9, 12)})
    requests["bbm10"] += (300, 360, 630, 660, 750, 900, 1037, 1200)
    for font, resolutions in requests.items():
        for dpi in resolutions:
            run("mf-nowin.exe", "-base=mf", "-interaction=nonstopmode",
                f"\\mode:=ljfour; mag:={dpi}/600; input {font}")
            run("gftopk.exe", f"{font}.{dpi}gf", f"{font}.{dpi}pk")
            put(root / "texmf-var/fonts/pk/arxiv" / f"dpi{dpi}" / (font + ".pk"),
                (work / f"{font}.{dpi}pk").read_bytes())


def initex(cache: Path, root: Path):
    tools = root / "bin/windows"
    fmt = root / "texmf-var/web2c/pdftex"
    fmt.mkdir(parents=True)
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "TEMP", "TMP", "USERNAME", "USERPROFILE",
        "PROGRAMFILES", "LOCALAPPDATA", "APPDATA", "COMSPEC", "PATHEXT"}}
    env.update(PATH=str(tools) + os.pathsep + str(Path(env["SYSTEMROOT"]) / "System32"),
               TEXMFROOT="..", TEXMFCNF="..;../texmf-dist/web2c",
               SOURCE_DATE_EPOCH="1795996800", FORCE_SOURCE_DATE="1", HJFY_NO_AUTO_FMT="1",
               MKTEXFMT="0", MKTEXPK="0", MKTEXTFM="0", MKTEXMF="0", openout_any="p", openin_any="p", shell_escape="f")
    engine = tools / "hjfy-pdflatex.exe"
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        p = subprocess.run([engine, "-ini", "-progname=pdflatex", "-jobname=pdflatex", "-interaction=nonstopmode",
                            "-halt-on-error", "-no-shell-escape", "-no-parse-first-line", "*pdflatex.ini"],
                           cwd=tmp, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.STDOUT, timeout=120, creationflags=subprocess.CREATE_NO_WINDOW)
        if p.returncode or not (Path(tmp) / "pdflatex.fmt").is_file():
            raise ValueError("INITEX failed:\n" + p.stdout[-1800:].decode("utf-8", "replace"))
        shutil.copyfile(Path(tmp) / "pdflatex.fmt", fmt / "pdflatex.fmt")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        bitmap_fonts(cache, root, Path(tmp), env)
    indexes(root / "texmf-var")


def build(cache: Path, root: Path):
    bin_dir = root / "bin/windows"
    legal = root / "licenses"
    put(legal / "THIRD_PARTY.md", (HERE / "THIRD_PARTY.md").read_bytes())
    for notice in sorted((HERE / "licenses").glob("*.txt")):
        put(legal / notice.name, notice.read_bytes())
    with zipfile.ZipFile(cache / ARCHIVE) as package:
        for name in ("hjfy-pdflatex.exe", "README.md", "README_zh.md", "LICENSE"):
            data = package.read(ARCHIVE[:-4] + "/" + name)
            put((bin_dir if name.endswith(".exe") else legal / "hjfy-pdflatex") / name, data)
    for name in LOCK["fonts"]:
        put((legal if name.endswith(".txt") else root / "cjk") / name, (cache / name).read_bytes())
    for name in LOCK["packages"]:
        unpack(root, cache / (name + ".tar.xz"))
    configuration(root)
    initex(cache, root)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cache", type=Path)
    ap.add_argument("target", type=Path)
    ap.add_argument("--offline", action="store_true")
    ap.add_argument("--inputs", type=Path)
    args = ap.parse_args()
    cache, target = args.cache.resolve(), args.target.resolve()
    cache.mkdir(parents=True, exist_ok=True)
    if args.inputs:
        source_bundle(args.inputs, cache)
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        list(pool.map(lambda spec: obtain(cache, spec, args.offline), assets()))
    if target.exists():
        raise ValueError("Use an empty destination: " + str(target))
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as work:
        root = Path(work) / "pdftex"
        build(cache, root)
        root.rename(target)
    print("Ready:", target)


if __name__ == "__main__":
    main()
