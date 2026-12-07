"""Fast orchestration tests; real media coverage lives in test_workflow.py."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import watermark


class PrepareTests(unittest.TestCase):
    def test_combines_edits_and_preserves_original(self):
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory)/'original.mp4', Path(directory)/'result.mp4'
            source.write_bytes(b'original')
            progress = []
            def clean(src, dest, regions, report):
                self.assertEqual(Path(src).read_bytes(), b'original')
                Path(dest).write_bytes(b'cleaned')
                report(100)
            def cut(src, dest, cuts, report):
                self.assertEqual(Path(src).read_bytes(), b'cleaned')
                Path(dest).write_bytes(b'cleaned-and-cut')
                report(100)
            with patch.object(watermark, 'remove_regions', clean), patch.object(watermark, 'remove_segments', cut):
                watermark.prepare_video(source, output, [{}], [{}], progress.append)
            self.assertEqual(source.read_bytes(), b'original')
            self.assertEqual(output.read_bytes(), b'cleaned-and-cut')
            self.assertEqual(progress, [50, 99, 100])
            self.assertEqual(sorted(p.name for p in Path(directory).iterdir()), ['original.mp4', 'result.mp4'])

    def test_failure_keeps_previous_result_and_cleans_intermediates(self):
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory)/'original.mp4', Path(directory)/'result.mp4'
            source.write_bytes(b'original'); output.write_bytes(b'previous')
            def clean(src, dest, *args): Path(dest).write_bytes(b'cleaned')
            with patch.object(watermark, 'remove_regions', clean), patch.object(watermark, 'remove_segments', side_effect=RuntimeError('failed')):
                with self.assertRaises(RuntimeError): watermark.prepare_video(source, output, [{}], [{}])
            self.assertEqual(source.read_bytes(), b'original')
            self.assertEqual(output.read_bytes(), b'previous')
            self.assertEqual(len(list(Path(directory).iterdir())), 2)

    def test_no_changes_copies_original_and_rejects_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory)/'original.mp4', Path(directory)/'result.mp4'
            source.write_bytes(b'original')
            watermark.prepare_video(source, output, [], [])
            self.assertEqual(output.read_bytes(), source.read_bytes())
            with self.assertRaises(ValueError): watermark.prepare_video(source, source, [], [])

    def test_each_operation_can_run_alone(self):
        for regions, cuts in [([{}], []), ([], [{}])]:
            with self.subTest(regions=regions, cuts=cuts), tempfile.TemporaryDirectory() as directory:
                source, output = Path(directory)/'original.mp4', Path(directory)/'result.mp4'
                source.write_bytes(b'original')
                def edit(src, dest, *args): Path(dest).write_bytes(b'edited')
                with patch.object(watermark, 'remove_regions', side_effect=edit) as clean, patch.object(watermark, 'remove_segments', side_effect=edit) as cut:
                    watermark.prepare_video(source, output, regions, cuts)
                    self.assertEqual(clean.call_count, bool(regions))
                    self.assertEqual(cut.call_count, bool(cuts))
                self.assertEqual(output.read_bytes(), b'edited')

if __name__ == '__main__': unittest.main()
