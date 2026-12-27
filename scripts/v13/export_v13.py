#!/usr/bin/env python3
"""Reproducible V13 export plan. Blender is optional and never edits the source blend."""
from pathlib import Path
import argparse, hashlib, json

def main():
 p=argparse.ArgumentParser(); p.add_argument("--source", default=r"F:\maltese素材\每日素材\2026-12-27\小白和小鸡毛-V13肢体与表情动作\制作记录\V13-models.blend"); p.add_argument("--output", default=r"F:\temp\maltese-3d-v13"); a=p.parse_args(); src=Path(a.source); out=Path(a.output); out.mkdir(parents=True,exist_ok=True)
 record={"source":str(src),"source_exists":src.exists(),"source_sha256":hashlib.sha256(src.read_bytes()).hexdigest() if src.exists() else None,"status":"planned","reason":"Blender CLI unavailable or source uses Geometry Nodes fur and pose snapshots; run this plan on a Blender host."}
 (out/"manifest.json").write_text(json.dumps(record,ensure_ascii=False,indent=2),encoding="utf-8"); print(json.dumps(record,ensure_ascii=False))
if __name__=="__main__": main()
