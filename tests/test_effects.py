"""Real-frame checks for region blur, strength and mixed watermark modes."""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import watermark


class RegionEffectsTests(unittest.TestCase):
    def test_invalid_effects_never_start_encoding(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(watermark, 'dimensions', return_value=(320, 180)), patch.object(watermark, '_run_with_progress') as encode:
            source, target = Path(directory)/'in.mp4', Path(directory)/'out.mp4'
            for options in [{'mode':'bad'}, {'mode':'blur','strength':0}, {'mode':'blur','strength':31}, {'mode':'blur','strength':float('nan')}, {'mode':'blur','strength':'bad'}]:
                with self.subTest(options=options), self.assertRaises(ValueError):
                    watermark.remove_regions(source, target, [dict(x=.2,y=.2,w=.3,h=.3,**options)])
            encode.assert_not_called()

    @unittest.skipUnless(shutil.which('ffmpeg'), 'Requires FFmpeg')
    def test_real_blur_strength_and_unselected_picture(self):
        with tempfile.TemporaryDirectory() as directory:
            source=Path(directory)/'source.mp4'
            subprocess.run(['ffmpeg','-v','error','-y','-f','lavfi','-i','testsrc2=s=320x180:r=10:d=1','-c:v','mpeg4',str(source)],check=True)
            def frame(video):
                return subprocess.run(['ffmpeg','-v','error','-i',str(video),'-frames:v','1','-f','rawvideo','-pix_fmt','gray','-'],capture_output=True,check=True).stdout
            outputs=[]
            with patch.object(watermark,'dimensions',return_value=(320,180)), patch.object(watermark,'duration_seconds',return_value=1):
                for strength in [1,30]:
                    target=Path(directory)/f'blur{strength}.mp4'
                    watermark.remove_regions(source,target,[dict(x=.25,y=.25,w=.5,h=.5,mode='blur',strength=strength)])
                    outputs.append(frame(target))
                # Tiny rectangles and frame edges must remain valid.
                watermark.remove_regions(source,Path(directory)/'edges.mp4',[
                    dict(x=0,y=0,w=.01,h=.02,mode='blur',strength=30),
                    dict(x=.5,y=.5,w=.5,h=.5,mode='blur',strength=15),
                ])
            original=frame(source)
            outside=[y*320+x for y in range(10,30) for x in range(10,50)]
            for result in outputs:
                self.assertLess(sum(abs(result[i]-original[i]) for i in outside)/len(outside),8)
            def contrast(result):
                return sum(abs(result[y*320+x]-result[y*320+x+1]) for y in range(55,120) for x in range(90,220))
            self.assertLess(contrast(outputs[1]),contrast(outputs[0]))

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'Requires full FFmpeg and ffprobe')
    def test_mixed_modes_and_batch_cuts(self):
        with tempfile.TemporaryDirectory() as directory:
            source,target=Path(directory)/'source.mp4',Path(directory)/'out.mp4'
            subprocess.run(['ffmpeg','-v','error','-y','-f','lavfi','-i','testsrc2=s=320x180:r=20:d=3','-f','lavfi','-i','sine=duration=3','-c:v','libx264','-c:a','aac','-shortest',str(source)],check=True)
            original=source.read_bytes()
            watermark.prepare_video(source,target,[dict(x=.1,y=.1,w=.2,h=.2),dict(x=.6,y=.6,w=.3,h=.3,mode='blur',strength=20)],[dict(start=.5,end=1),dict(start=2,end=2.5)])
            self.assertAlmostEqual(watermark.duration_seconds(target),2,delta=.15)
            self.assertEqual(source.read_bytes(),original)


if __name__=='__main__': unittest.main()
