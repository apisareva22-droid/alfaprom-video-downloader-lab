"""Integration coverage using actual FFmpeg, ffprobe and yt-dlp downloads."""
import hashlib
import http.server
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import app
import watermark


class WorkflowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name)
        cls.source = cls.root / 'alfaprom_video.mp4'
        cls.short = cls.root / 'short.mp4'
        vf = 'drawbox=x=4:y=4:w=38:h=20:color=white:t=fill,drawbox=x=140:y=75:w=40:h=20:color=white:t=fill'
        subprocess.run(['ffmpeg','-v','error','-y','-f','lavfi','-i','color=c=blue:s=320x180:r=12:d=2','-f','lavfi','-i','sine=frequency=440:duration=2','-vf',vf,'-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',str(cls.source)], check=True)
        subprocess.run(['ffmpeg','-v','error','-y','-i',str(cls.source),'-t','0.25','-an','-c:v','copy',str(cls.short)],check=True)
        cls.source_hash = cls.digest(cls.source)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    @staticmethod
    def digest(path):
        return hashlib.sha256(Path(path).read_bytes()).hexdigest()

    def setUp(self):
        app.tasks.clear()
        app.queue.clear()
        app.worker_running = False
        self.client = app.app.test_client()
        app.tasks['test'] = {'status':'ready','file':str(self.source),'filename':'original.mp4','progress':100}

    def tearDown(self):
        self.assertEqual(self.digest(self.source), self.source_hash)

    def test_short_preview(self):
        dest=self.root/'short.jpg'
        watermark.preview_frame(self.short,dest)
        self.assertGreater(dest.stat().st_size,0)

    def test_five_regions_at_edges_and_center(self):
        regions=[{'x':x,'y':y,'w':0.15,'h':0.2} for x,y in [(0,0),(.85,0),(0,.8),(.85,.8),(.425,.4)]]
        dest=self.root/'five.mp4'
        watermark.remove_regions(self.source,dest,regions)
        info=app.ffprobe(dest)
        self.assertEqual([s['codec_name'] for s in info['streams']],['h264','aac'])
        self.assertAlmostEqual(float(info['format']['duration']),2,delta=.15)
        self.assertEqual(watermark.dimensions(dest),(320,180))
        # The white centre mark on a uniform blue background must disappear.
        def pixel(video):
            return subprocess.run(['ffmpeg','-v','error','-i',str(video),'-frames:v','1','-vf','crop=2:2:150:80','-f','rawvideo','-pix_fmt','rgb24','-'],capture_output=True,check=True).stdout
        self.assertGreater(sum(pixel(self.source)),2000)
        self.assertLess(sum(pixel(dest)),1500)

    def test_no_audio(self):
        dest=self.root/'silent.mp4'
        watermark.remove_regions(self.short,dest,[{'x':.4,'y':.4,'w':.2,'h':.2}])
        self.assertEqual([s['codec_type'] for s in app.ffprobe(dest)['streams']],['video'])

    def test_rotated_video_matches_preview(self):
        rotated=self.root/'rotated.mp4'
        subprocess.run(['ffmpeg','-v','error','-y','-display_rotation:v:0','90','-i',str(self.source),'-c','copy',str(rotated)],check=True)
        self.assertEqual(watermark.dimensions(rotated),(180,320))
        dest=self.root/'rotated-clean.mp4'
        watermark.remove_regions(rotated,dest,[{'x':.8,'y':.8,'w':.2,'h':.2}])
        self.assertEqual(watermark.dimensions(dest),(180,320))

    def test_conversion_reports_output_codecs(self):
        src=self.root/'mpeg4.avi'
        subprocess.run(['ffmpeg','-v','error','-y','-i',str(self.short),'-c:v','mpeg4',str(src)],check=True)
        dest=self.root/'converted.mp4'
        _,vc,ac=app.normalize(src,dest)
        self.assertEqual((vc,ac),('h264',None))
        self.assertEqual(app.ffprobe(dest)['streams'][0]['codec_name'],'h264')

    def test_worker_failure_and_retry(self):
        with patch('app.remove_regions',side_effect=RuntimeError('test failure')):
            app.edit_watermarks('test',[{}])
        self.assertEqual(app.tasks['test']['edit_status'],'error')
        response=self.client.get('/api/file/test')
        self.assertEqual(response.status_code,200)
        response.close()
        app.edit_watermarks('test',[{'x':.4,'y':.4,'w':.2,'h':.2}])
        self.assertEqual(app.tasks['test']['edit_status'],'ready')

    def test_refuses_overwrite_original(self):
        with self.assertRaises(ValueError):
            watermark.remove_regions(self.source,self.source,[{'x':.1,'y':.1,'w':.2,'h':.2}])

    def test_failed_edit_preserves_last_result(self):
        output=self.root/'existing.mp4'
        output.write_bytes(b'previous result')
        with patch('watermark.subprocess.run',return_value=subprocess.CompletedProcess([],1,'','failed')),patch('watermark.dimensions',return_value=(320,180)):
            with self.assertRaises(RuntimeError):
                watermark.remove_regions(self.source,output,[{'x':.1,'y':.1,'w':.2,'h':.2}])
        self.assertEqual(output.read_bytes(),b'previous result')
        self.assertFalse(list(self.root.glob('.edit-*.mp4')))

    def test_invalid_regions(self):
        for regions in [[],[{}],[None],[{'x':float('nan'),'y':0,'w':.2,'h':.2}],[{'x':.99,'y':.99,'w':.2,'h':.2}], [{}]*6]:
            with self.subTest(regions=regions):
                self.assertEqual(self.client.post('/api/watermark/test',json={'regions':regions}).status_code,400)
        self.assertEqual(self.client.post('/api/watermark/test',json=['bad']).status_code,400)

    def test_edit_requires_ready(self):
        app.tasks['test']['status']='downloading'
        self.assertEqual(self.client.post('/api/watermark/test',json={'regions':[{}]}).status_code,400)

    def test_duplicate_edit(self):
        app.tasks['test']['edit_status']='processing'
        self.assertEqual(self.client.post('/api/watermark/test',json={'regions':[{'x':.1,'y':.1,'w':.2,'h':.2}]}).status_code,409)

    def test_password_protects_edit_routes(self):
        with patch.object(app,'APP_PASSWORD','test-secret'):
            for path in ['/api/preview/test','/api/watermark/status/test','/api/watermark/file/test']:
                self.assertEqual(self.client.get(path).status_code,401)
            self.assertEqual(self.client.post('/api/watermark/test',json={}).status_code,401)
            response=self.client.get('/api/preview/test',headers={'X-ALFAPROM-PASSWORD':'test-secret'})
            self.assertEqual(response.status_code,200)
            response.close()

    def test_separate_downloads(self):
        response=self.client.post('/api/watermark/test',json={'regions':[{'x':.4,'y':.4,'w':.2,'h':.2}]})
        self.assertEqual(response.status_code,202)
        deadline=time.monotonic()+30
        while app.tasks['test'].get('edit_status')=='processing' and time.monotonic()<deadline:
            time.sleep(.05)
        self.assertEqual(app.tasks['test']['edit_status'],'ready',app.tasks['test'].get('edit_error'))
        original=self.client.get('/api/file/test')
        edited=self.client.get('/api/watermark/file/test')
        self.assertEqual(original.status_code,200)
        self.assertEqual(edited.status_code,200)
        self.assertEqual(hashlib.sha256(original.data).hexdigest(),self.source_hash)
        self.assertNotEqual(original.data,edited.data)
        self.assertIn('original.mp4',original.headers['Content-Disposition'])
        self.assertIn('ALFAPROM_without_watermarks.mp4',edited.headers['Content-Disposition'])
        self.assertNotIn('edited_file',self.client.get('/api/status/test').json)
        original.close()
        edited.close()

    def test_real_download_and_normalization(self):
        # Only public-address validation is replaced so a private fixture server
        # can be used. yt-dlp and FFmpeg execute normally, without mocks.
        from functools import partial
        class QuietHandler(http.server.SimpleHTTPRequestHandler):
            def log_message(self,*args): pass
        server=http.server.ThreadingHTTPServer(('127.0.0.1',0),partial(QuietHandler,directory=str(self.root)))
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as jobs,patch.object(app,'BASE',Path(jobs)),patch.object(app,'valid_url',return_value=True):
                response=self.client.post('/api/download',json={'url':f'http://127.0.0.1:{server.server_port}/alfaprom_video.mp4'})
                self.assertEqual(response.status_code,200)
                job=response.json['id']
                deadline=time.monotonic()+40
                while app.tasks[job]['status'] not in ('ready','error') and time.monotonic()<deadline:
                    time.sleep(.05)
                self.assertEqual(app.tasks[job]['status'],'ready',app.tasks[job].get('error'))
                self.assertEqual(app.tasks[job]['codecs'],'h264/aac')
                download=self.client.get('/api/file/'+job)
                self.assertEqual(download.status_code,200)
                self.assertGreater(len(download.data),0)
                download.close()
        finally:
            server.shutdown()
            server.server_close()


if __name__=='__main__':
    unittest.main()
