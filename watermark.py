"""Optional watermark editing: non-destructive FFmpeg delogo processing."""
import json
import math
import uuid
import subprocess
from pathlib import Path

def dimensions(video):
    p = subprocess.run(["ffprobe","-v","error","-select_streams","v:0","-show_entries","stream=width,height:stream_side_data=rotation","-of","json",str(video)],capture_output=True,text=True,timeout=60,check=True)
    stream=json.loads(p.stdout)["streams"][0]
    width,height=int(stream['width']),int(stream['height'])
    rotation=next((s['rotation'] for s in stream.get('side_data_list',[]) if 'rotation' in s),0)
    return (height,width) if abs(round(rotation)) % 180 == 90 else (width,height)

def preview_frame(video,output):
    pending=Path(output).with_name(f'.preview-{uuid.uuid4().hex}.jpg')
    try:
        subprocess.run(["ffmpeg","-y","-i",str(video),"-frames:v","1","-q:v","3",str(pending)],capture_output=True,text=True,timeout=120,check=True)
        if not pending.is_file() or not pending.stat().st_size:
            raise RuntimeError("Не удалось получить кадр видео.")
        pending.replace(output)
    finally:
        pending.unlink(missing_ok=True)
    return output

def duration_seconds(video):
    p = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(video)], capture_output=True, text=True, timeout=60, check=True)
    return max(0.01, float(p.stdout.strip()))

def _run_with_progress(cmd, duration, progress):
    """Run FFmpeg while exposing its machine-readable progress to the web UI."""
    p = subprocess.Popen(cmd + ["-progress", "pipe:1", "-nostats"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
    last = 0
    try:
        for line in p.stdout:
            key, _, value = line.strip().partition("=")
            if key == "out_time_ms" and value.isdigit():
                percent = min(99, max(last, int((int(value) / 1_000_000) * 100 / duration)))
                last = percent
                if progress: progress(percent)
        stderr = p.stderr.read()
        if p.wait() != 0:
            raise RuntimeError(stderr[-1500:])
        if progress: progress(100)
    finally:
        if p.poll() is None:
            p.kill()

def remove_regions(video, output, regions, progress=None):
    if Path(video).resolve() == Path(output).resolve():
        raise ValueError("Результат должен сохраняться отдельно от оригинала.")
    width,height=dimensions(video)
    if not isinstance(regions,list) or not 1<=len(regions)<=5: raise ValueError("Выберите от 1 до 5 областей.")
    if min(width,height)<4: raise ValueError("Слишком маленький кадр.")
    filters=[]
    for region in regions:
        try:
            x,y,w,h=[float(region[key]) for key in ("x","y","w","h")]
        except (ValueError,TypeError,KeyError,OverflowError):
            raise ValueError("Неверные координаты области.")
        if not (0<=x<1 and 0<=y<1 and 0<w<=1 and 0<h<=1 and x+w<=1.001 and y+h<=1.001):
            raise ValueError("Область должна находиться внутри кадра.")
        # delogo needs one neighbouring pixel on every side of its rectangle.
        px=max(1,int(x*width));py=max(1,int(y*height))
        right=min(width-1,math.ceil((x+w)*width))
        bottom=min(height-1,math.ceil((y+h)*height))
        pw=right-px;ph=bottom-py
        if pw<2 or ph<2: raise ValueError("Слишком маленькая область.")
        filters.append(f"delogo=x={px}:y={py}:w={pw}:h={ph}:show=0")
    pending=Path(output).with_name(f'.edit-{uuid.uuid4().hex}.mp4')
    cmd=["ffmpeg","-y","-i",str(video),"-vf",",".join(filters),"-map","0:v:0","-map","0:a:0?","-c:v","libx264","-preset","veryfast","-crf","20","-pix_fmt","yuv420p","-c:a","aac","-b:a","192k","-movflags","+faststart",str(pending)]
    try:
        _run_with_progress(cmd, duration_seconds(video), progress)
        pending.replace(output)
    except Exception:
        pending.unlink(missing_ok=True)
        raise
    return output

def remove_segments(video, output, cuts, progress=None):
    """Create a new MP4 with the requested time ranges omitted, preserving source."""
    if Path(video).resolve() == Path(output).resolve():
        raise ValueError("Результат должен сохраняться отдельно от оригинала.")
    duration = duration_seconds(video)
    if not isinstance(cuts, list) or not cuts or len(cuts) > 20:
        raise ValueError("Выберите от 1 до 20 фрагментов для вырезки.")
    parsed=[]
    for cut in cuts:
        try: start,end=float(cut['start']),float(cut['end'])
        except (KeyError,TypeError,ValueError,OverflowError): raise ValueError("Неверный интервал вырезки.")
        if not (0 <= start < end <= duration + .1) or end-start < .05:
            raise ValueError("Неверный интервал вырезки.")
        parsed.append((max(0,start),min(duration,end)))
    parsed.sort()
    merged=[]
    for start,end in parsed:
        if merged and start <= merged[-1][1]: merged[-1]=(merged[-1][0],max(end,merged[-1][1]))
        else: merged.append((start,end))
    keep=[]; cursor=0.0
    for start,end in merged:
        if start-cursor >= .05: keep.append((cursor,start))
        cursor=end
    if duration-cursor >= .05: keep.append((cursor,duration))
    if not keep: raise ValueError("Нельзя вырезать всё видео.")
    info = subprocess.run(["ffprobe","-v","error","-select_streams","a:0","-show_entries","stream=index","-of","csv=p=0",str(video)],capture_output=True,text=True,timeout=60)
    has_audio = bool(info.stdout.strip())
    parts=[]
    for i,(start,end) in enumerate(keep):
        parts.append(f"[0:v]trim=start={start}:end={end},setpts=PTS-STARTPTS[v{i}]")
        if has_audio: parts.append(f"[0:a]atrim=start={start}:end={end},asetpts=PTS-STARTPTS[a{i}]")
    if has_audio:
        labels=''.join(f'[v{i}][a{i}]' for i in range(len(keep)))
        parts.append(f'{labels}concat=n={len(keep)}:v=1:a=1[v][a]')
        maps=['-map','[v]','-map','[a]']
    else:
        labels=''.join(f'[v{i}]' for i in range(len(keep)))
        parts.append(f'{labels}concat=n={len(keep)}:v=1:a=0[v]')
        maps=['-map','[v]']
    pending=Path(output).with_name(f'.cut-{uuid.uuid4().hex}.mp4')
    cmd=['ffmpeg','-y','-i',str(video),'-filter_complex',';'.join(parts),*maps,'-c:v','libx264','-preset','veryfast','-crf','20','-pix_fmt','yuv420p']
    if has_audio: cmd += ['-c:a','aac','-b:a','192k']
    cmd += ['-movflags','+faststart',str(pending)]
    try:
        _run_with_progress(cmd, sum(end-start for start,end in keep), progress)
        pending.replace(output)
    except Exception:
        pending.unlink(missing_ok=True)
        raise
    return output


