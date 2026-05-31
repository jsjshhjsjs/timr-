Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(400,80)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
$f = New-Object System.Drawing.Font('Arial', 24)
$g.DrawString('Hello World', $f, [System.Drawing.Brushes]::Black, 10, 20)
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$bytes = $ms.ToArray()
[Convert]::ToBase64String($bytes) | Out-File -FilePath test-img.txt -NoNewline
$g.Dispose(); $bmp.Dispose(); $ms.Dispose()
Write-Output "Done. Size: $($bytes.Length) bytes"
