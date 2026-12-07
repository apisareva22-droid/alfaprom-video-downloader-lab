import os, uuid, threading, subprocess, json, shutil, socket, ipaddress, math
import tempfile
from pathlib import Path
from urllib.parse import urlparse
from flask import Flask, request, jsonify, render_template, send_file, abort, Response
import yt_dlp
from watermark import preview_frame, remove_regions, remove_segments, prepare_video, effect_frame

app = Flask(__name__)
BASE = Path(os.getenv('JOBS_DIR', str(Path(tempfile.gettempdir()) / 'alfaprom_jobs')))
BASE.mkdir(parents=True, exist_ok=True)
MAX_FILE_MB = int(os.getenv('MAX_FILE_MB', '2048'))
APP_PASSWORD = os.getenv('APP_PASSWORD', '')

tasks = {}
queue = []
lock = threading.Lock()
worker_running = False

def valid_url(url):
    try:
        p = urlparse(url)
        if p.scheme not in ('http', 'https') or not p.hostname:
            return False
        host = p.hostname
        if host.lower() in ('localhost',): return False
        infos = socket.getaddrinfo(host, None)
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if not ip.is_global:
                return False
        return True
    except Exception:
        return False

def ffprobe(path):
    r = subprocess.run(['ffprobe','-v','error','-show_streams','-show_format','-of','json',str(path)], capture_output=True, text=True, timeout=60)
    if r.returncode != 0: raise RuntimeError(r.stderr[-1000:])
    return json.loads(r.stdout)

def choose_source_file(jobdir):
    files = [p for p in jobdir.iterdir() if p.is_file() and p.suffix.lower() not in ('.part','.ytdl')]
    if not files: return None
    return max(files, key=lambda p: p.stat().st_size)

def normalize(src, out):
    info = ffprobe(src)
    streams = info.get('streams', [])
    v = next((s for s in streams if s.get('codec_type') == 'video'), None)
    a = next((s for s in streams if s.get('codec_type') == 'audio'), None)
    if not v: raise RuntimeError('В исходном файле не найден видеопоток.')
    vcodec = v.get('codec_name')
    acodec = a.get('codec_name') if a else None
    if vcodec == 'h264' and (acodec in ('aac', None)):
        cmd = ['ffmpeg','-y','-i',str(src),'-map','0:v:0','-map','0:a:0?','-c','copy','-movflags','+faststart',str(out)]
    else:
        cmd = ['ffmpeg','-y','-i',str(src),'-map','0:v:0','-map','0:a:0?','-c:v','libx264','-preset','medium','-crf','20','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-movflags','+faststart',str(out)]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
    if r.returncode != 0: raise RuntimeError(r.stderr[-2500:])
    return out, 'h264', 'aac' if a else None

def process(jobid, url):
    global worker_running
    jobdir = BASE / jobid
    jobdir.mkdir(parents=True, exist_ok=True)
    try:
        tasks[jobid]['status'] = 'downloading'
        def hook(d):
            if d.get('status') == 'downloading':
                total = d.get('total_bytes') or d.get('total_bytes_estimate')
                done = d.get('downloaded_bytes', 0)
                if total:
                    tasks[jobid]['progress'] = min(95, int(done * 100 / total))
        opts = {
            'outtmpl': str(jobdir / '%(title).150s.%(ext)s'),
            'format': 'best',
            'noplaylist': True,
            'retries': 5,
            'fragment_retries': 5,
            'concurrent_fragment_downloads': 4,
            'progress_hooks': [hook],
            'quiet': True,
            'no_warnings': True,
            'restrictfilenames': True,
            'max_filesize': MAX_FILE_MB * 1024 * 1024,
        }
        with yt_dlp.YoutubeDL(opts) as ydl:
            meta = ydl.extract_info(url, download=True)
            title = meta.get('title') or 'video'
        src = choose_source_file(jobdir)
        if not src: raise RuntimeError('Видео не удалось скачать.')
        if src.stat().st_size > MAX_FILE_MB * 1024 * 1024:
            raise RuntimeError(f'Файл больше установленного лимита {MAX_FILE_MB} МБ.')
        tasks[jobid]['status'] = 'converting'
        # Keep a downloaded file with this exact name from becoming its own output.
        ready_dir = jobdir / 'ready'
        ready_dir.mkdir(exist_ok=True)
        out = ready_dir / 'alfaprom_video.mp4'
        _, vc, ac = normalize(src, out)
        tasks[jobid].update(status='ready', progress=100, file=str(out), filename=f'ALFAPROM_{title}.mp4', codecs=f'{vc}/{ac or "none"}')
    except Exception as e:
        tasks[jobid].update(status='error', error=str(e))
    finally:
        with lock:
            worker_running = False
            if queue:
                nxt = queue.pop(0)
                worker_running = True
                threading.Thread(target=process, args=(nxt['id'], nxt['url']), daemon=True).start()

def require_password():
    if APP_PASSWORD and request.headers.get('X-ALFAPROM-PASSWORD') != APP_PASSWORD and request.form.get('password') != APP_PASSWORD and request.args.get('password') != APP_PASSWORD:
        return False
    return True

@app.get('/')
def index(): return render_template('editor.html', protected=bool(APP_PASSWORD))

@app.post('/api/download')
def create():
    if not require_password(): return jsonify(error='Неверный пароль.'), 401
    data = request.get_json(silent=True) or request.form
    if not hasattr(data, 'get') or not isinstance(data.get('url'), str):
        return jsonify(error='Укажи ссылку на видео.'), 400
    url = (data.get('url') or '').strip()
    if not valid_url(url): return jsonify(error='Укажи корректную публичную http/https ссылку на видео.'), 400
    jobid = uuid.uuid4().hex
    with lock:
        tasks[jobid] = {'status':'queued','progress':0}
        queue.append({'id':jobid,'url':url})
        global worker_running
        if not worker_running:
            worker_running = True
            nxt = queue.pop(0)
            threading.Thread(target=process, args=(nxt['id'], nxt['url']), daemon=True).start()
    return jsonify(id=jobid)

@app.get('/api/status/<jobid>')
def status(jobid):
    t = tasks.get(jobid)
    if not t: return jsonify(error='Задача не найдена.'), 404
    result = {k:t[k] for k in ('status','progress','filename','codecs','error') if k in t}
    if t.get('status') == 'ready': result['download'] = f'/api/file/{jobid}'
    return jsonify(result)

@app.get('/api/file/<jobid>')
def file(jobid):
    t = tasks.get(jobid)
    if not t or t.get('status') != 'ready': abort(404)
    p = Path(t['file'])
    if not p.exists(): abort(404)
    return send_file(p, as_attachment=True, download_name=t.get('filename','ALFAPROM_video.mp4'), mimetype='video/mp4')

@app.get('/api/stream/<jobid>')
def stream(jobid):
    if not require_password(): abort(401)
    t=tasks.get(jobid)
    if not t or t.get('status')!='ready': abort(404)
    p=Path(t['file'])
    if not p.exists(): abort(404)
    return send_file(p, mimetype='video/mp4', conditional=True)


@app.get('/api/preview/<jobid>')
def preview(jobid):
    if not require_password(): abort(401)
    t=tasks.get(jobid)
    if not t or t.get('status')!='ready': abort(404)
    source=Path(t['file'])
    if not source.exists(): abort(404)
    dest=source.parent/'preview.jpg'
    if not dest.exists():
        try: preview_frame(source,dest)
        except Exception: abort(500)
    return send_file(dest,mimetype='image/jpeg')

def edit_watermarks(jobid, regions):
    task=tasks[jobid]
    output=Path(task['file']).parent/'alfaprom_video_cleaned.mp4'
    try:
        task['edit_progress']=0
        remove_regions(task['file'],output,regions,lambda value: task.update(edit_progress=value))
        task['edited_file']=str(output)
        task['edit_status']='ready'
    except Exception as exc:
        task['edit_status']='error'
        task['edit_error']=str(exc)

def edit_cuts(jobid, cuts):
    task=tasks[jobid]
    output=Path(task['file']).parent/'alfaprom_video_cut.mp4'
    try:
        task['cut_progress']=0
        remove_segments(task['file'],output,cuts,lambda value: task.update(cut_progress=value))
        task['cut_file']=str(output)
        task['cut_status']='ready'
    except Exception as exc:
        task['cut_status']='error'
        task['cut_error']=str(exc)

@app.post('/api/watermark/<jobid>')
def watermark(jobid):
    if not require_password(): return jsonify(error='Неверный пароль.'),401
    t=tasks.get(jobid)
    if not t or t.get('status')!='ready': return jsonify(error='Сначала подготовьте MP4.'),400
    data=request.get_json(silent=True)
    if not isinstance(data,dict):
        return jsonify(error='Некорректный запрос.'),400
    regions=data.get('regions')
    if not isinstance(regions,list) or not 1<=len(regions)<=5:
        return jsonify(error='Выберите от 1 до 5 областей.'),400
    # Reject malformed rectangles before starting work.
    try:
        for r in regions:
            x,y,w,h=[float(r[k]) for k in ('x','y','w','h')]
            if not (0<=x<1 and 0<=y<1 and 0<w<=1 and 0<h<=1 and x+w<=1.001 and y+h<=1.001):
                raise ValueError()
    except (ValueError,KeyError,TypeError,OverflowError):
        return jsonify(error='Некорректная область удаления.'),400
    with lock:
        if t.get('edit_status')=='processing': return jsonify(error='Обработка уже выполняется.'),409
        t['edit_status']='processing'
        t.pop('edit_error',None)
        t.pop('edited_file',None)
    threading.Thread(target=edit_watermarks,args=(jobid,regions),daemon=True).start()
    return jsonify(status='processing'),202

@app.get('/api/watermark/status/<jobid>')
def watermark_status(jobid):
    if not require_password(): abort(401)
    t=tasks.get(jobid)
    if not t: abort(404)
    result={'status':t.get('edit_status','idle'),'progress':t.get('edit_progress',0)}
    if result['status']=='ready': result['download']=f'/api/watermark/file/{jobid}'
    if result['status']=='error': result['error']=t.get('edit_error','Ошибка обработки')
    return jsonify(result)

@app.get('/api/watermark/file/<jobid>')
def watermark_file(jobid):
    if not require_password(): abort(401)
    t=tasks.get(jobid)
    if not t or t.get('edit_status')!='ready': abort(404)
    path=Path(t['edited_file'])
    if not path.exists(): abort(404)
    return send_file(path,as_attachment=True,download_name='ALFAPROM_without_watermarks.mp4',mimetype='video/mp4')

@app.post('/api/cut/<jobid>')
def cut(jobid):
    if not require_password(): return jsonify(error='Неверный пароль.'),401
    t=tasks.get(jobid)
    if not t or t.get('status')!='ready': return jsonify(error='Сначала подготовьте MP4.'),400
    data=request.get_json(silent=True)
    cuts=data.get('cuts') if isinstance(data,dict) else None
    if not isinstance(cuts,list) or not 1<=len(cuts)<=20: return jsonify(error='Выберите от 1 до 20 фрагментов для вырезки.'),400
    with lock:
        if t.get('cut_status')=='processing': return jsonify(error='Монтаж уже выполняется.'),409
        t['cut_status']='processing';t['cut_progress']=0;t.pop('cut_error',None);t.pop('cut_file',None)
    threading.Thread(target=edit_cuts,args=(jobid,cuts),daemon=True).start()
    return jsonify(status='processing'),202

@app.get('/api/cut/status/<jobid>')
def cut_status(jobid):
    if not require_password(): abort(401)
    t=tasks.get(jobid)
    if not t: abort(404)
    result={'status':t.get('cut_status','idle'),'progress':t.get('cut_progress',0)}
    if result['status']=='ready': result['download']=f'/api/cut/file/{jobid}'
    if result['status']=='error': result['error']=t.get('cut_error','Ошибка монтажа')
    return jsonify(result)

@app.get('/api/cut/file/<jobid>')
def cut_file(jobid):
    if not require_password(): abort(401)
    t=tasks.get(jobid)
    if not t or t.get('cut_status')!='ready': abort(404)
    path=Path(t['cut_file'])
    if not path.exists(): abort(404)
    return send_file(path,as_attachment=True,download_name='ALFAPROM_without_selected_fragments.mp4',mimetype='video/mp4')

@app.get('/health')
def health(): return 'ok'

def edit_video(jobid, regions, cuts):
    task = tasks[jobid]
    version = uuid.uuid4().hex
    output = Path(task['file']).parent / f'alfaprom_video_finished_{version}.mp4'
    try:
        prepare_video(task['file'], output, regions, cuts,
                      lambda value: task.update(result_progress=value))
        versions = task.setdefault('result_versions', {})
        versions[version] = str(output)
        task.update(result_file=str(output), result_version=version, result_progress=100, result_status='ready')
        # Keep the displayed result available while its replacement is being prepared.
        while len(versions) > 2:
            obsolete = next(iter(versions))
            try:
                Path(versions.pop(obsolete)).unlink(missing_ok=True)
            except OSError:
                app.logger.warning('Could not remove obsolete result for %s', jobid)
    except Exception:
        app.logger.exception('Combined video processing failed for %s', jobid)
        task.update(result_status='error', result_error='Не удалось подготовить видео. Попробуйте ещё раз.')

frame_preview_lock = threading.BoundedSemaphore(1)

@app.post('/api/effects/frame/<jobid>')
def preview_effects_frame(jobid):
    if not require_password(): return jsonify(error='Неверный пароль.'),401
    task=tasks.get(jobid)
    if not task or task.get('status')!='ready': return jsonify(error='Сначала скачайте видео.'),400
    data=request.get_json(silent=True)
    if not isinstance(data,dict) or not isinstance(data.get('regions'),list) or not 1<=len(data['regions'])<=5:
        return jsonify(error='Выберите от 1 до 5 областей.'),400
    try:
        time=float(data.get('time',0))
        if not math.isfinite(time) or not 0<=time<=86400: raise ValueError()
    except (TypeError,ValueError,OverflowError): return jsonify(error='Неверное время кадра.'),400
    if task.get('result_status')=='processing' or not frame_preview_lock.acquire(blocking=False):
        return jsonify(error='Предпросмотр занят. Повторите через несколько секунд.'),429
    try:
        image=effect_frame(task['file'],data['regions'],time)
        return Response(image,mimetype='image/jpeg',headers={'Cache-Control':'no-store'})
    except (ValueError,TypeError,KeyError): return jsonify(error='Проверьте выбранные области.'),400
    except Exception:
        app.logger.exception('Draft frame preview failed for %s',jobid)
        return jsonify(error='Не удалось уточнить кадр. Доступен приблизительный предпросмотр.'),503
    finally: frame_preview_lock.release()

@app.post('/api/edit/<jobid>')
def start_edit(jobid):
    if not require_password(): return jsonify(error='Неверный пароль.'), 401
    task = tasks.get(jobid)
    if not task or task.get('status') != 'ready':
        return jsonify(error='Сначала скачайте видео.'), 400
    data = request.get_json(silent=True)
    if not isinstance(data, dict): return jsonify(error='Некорректный запрос.'), 400
    regions, cuts = data.get('regions', []), data.get('cuts', [])
    if (not isinstance(regions, list) or not isinstance(cuts, list)
            or len(regions) > 5 or len(cuts) > 20):
        return jsonify(error='Можно выбрать до 5 надписей и до 20 фрагментов.'), 400
    with lock:
        if task.get('result_status') == 'processing':
            return jsonify(error='Видео уже обрабатывается.'), 409
        task.update(result_status='processing', result_progress=0)
        task.pop('result_error', None)
    threading.Thread(target=edit_video, args=(jobid, regions, cuts), daemon=True).start()
    return jsonify(status='processing'), 202

@app.get('/api/edit/status/<jobid>')
def edit_status(jobid):
    if not require_password(): abort(401)
    task = tasks.get(jobid)
    if not task: return jsonify(error='Видео не найдено. Скачайте его заново.'), 404
    result = {'status': task.get('result_status', 'idle'), 'progress': task.get('result_progress', 0)}
    if result['status'] == 'ready':
        version = task['result_version']
        result.update(download=f'/api/edit/file/{jobid}?version={version}', preview=f'/api/edit/stream/{jobid}?version={version}')
    if result['status'] == 'error': result['error'] = task['result_error']
    return jsonify(result)

def finished_file(jobid, attachment):
    if not require_password(): abort(401)
    task = tasks.get(jobid)
    if not task: abort(404)
    version = request.args.get('version')
    filename = task.get('result_versions', {}).get(version) if version else task.get('result_file')
    if not filename: abort(404)
    path = Path(filename)
    if not path.is_file(): abort(404)
    return send_file(path, as_attachment=attachment, conditional=True,
                     download_name='ALFAPROM_finished.mp4', mimetype='video/mp4')

@app.get('/api/edit/file/<jobid>')
def download_finished(jobid):
    return finished_file(jobid, True)

@app.get('/api/edit/stream/<jobid>')
def stream_finished(jobid):
    return finished_file(jobid, False)

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=int(os.getenv('PORT','10000')))


