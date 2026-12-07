"""Draft frames share export filters and never create a video output."""
import subprocess
import unittest
from unittest.mock import patch
import watermark


class FramePreviewTests(unittest.TestCase):
    def test_frame_uses_same_filters_as_export_and_returns_jpeg(self):
        regions=[dict(x=.1,y=.2,w=.3,h=.2),dict(x=.6,y=.5,w=.3,h=.3,mode='blur',strength=25)]
        filters,label=watermark.region_filtergraph(1920,1080,regions)
        with patch.object(watermark,'dimensions',return_value=(1920,1080)),patch.object(watermark.subprocess,'run',return_value=subprocess.CompletedProcess([],0,b'\xff\xd8image','')) as run:
            self.assertEqual(watermark.effect_frame('original.mp4',regions,12.5),b'\xff\xd8image')
        args=run.call_args.args[0]
        graph=args[args.index('-filter_complex')+1]
        self.assertTrue(graph.startswith(';'.join(filters)))
        self.assertIn(f'[{label}]scale=',graph)
        self.assertEqual(args[args.index('-ss')+1],'12.5')
        self.assertEqual(args[args.index('-frames:v')+1],'1')
        self.assertEqual(args[-1],'pipe:1')
        self.assertEqual(run.call_args.kwargs['timeout'],30)

    def test_empty_frame_is_reported_as_failure(self):
        with patch.object(watermark,'dimensions',return_value=(320,180)),patch.object(watermark.subprocess,'run',return_value=subprocess.CompletedProcess([],0,b'','')):
            with self.assertRaises(ValueError):watermark.effect_frame('video.mp4',[dict(x=.2,y=.2,w=.2,h=.2)],0)

if __name__=='__main__':unittest.main()
