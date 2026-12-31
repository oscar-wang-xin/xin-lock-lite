<#
.SYNOPSIS
  xin-lock-lite · 鑫锁.lite · 正式应用图标生成脚本（朱砂方印「鑫」）。

.DESCRIPTION
  生成 src-tauri/icons/ 下的全部 Windows / Tauri 图标：
    - icon.ico         多尺寸 16/24/32/48/64/128/256（<=128 用 32bpp DIB + AND 掩码，256 用 PNG 压缩帧）
    - 32x32.png        32x32
    - 128x128.png      128x128
    - 128x128@2x.png   256x256
    - icon.png         512x512
    - 方印底色：朱砂 #A33A2B（src/src/themes/themes.ts xuan 主题 seal / tokens.css --seal）
    - 边框深色：朱砂深 #8B3023（sealDeep）
    - 印文：暖白 #F8F0E1（与朱砂底对比度约 6:1）
  小尺寸特化：<=24px 不直接缩小「鑫」字，改用单「金」粗体笔画（印形不变），
  32px 起使用完整「鑫」字；每个尺寸独立栅格化（4x–8x 超采样后高质量缩小），不直接缩放截图。

.PARAMETER PreviewPath
  可选：把 16/24/32/48/64/128/256 的放大对照图（含 1:1 实际尺寸条）写到该路径。

.PARAMETER FontName
  中文字体名（默认「黑体」SimHei Bold；本机另有 微软雅黑 / 宋体 / 华文新魏 等可替换）。
#>
param(
    [string]$PreviewPath = '',
    [string]$FontName = '黑体'
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$OutDir = $PSScriptRoot
if (-not $OutDir) { $OutDir = Split-Path -Parent $MyInvocation.MyCommand.Path }

$ColorSeal = [System.Drawing.ColorTranslator]::FromHtml('#A33A2B')
$ColorSealDeep = [System.Drawing.ColorTranslator]::FromHtml('#8B3023')
$ColorGlyph = [System.Drawing.ColorTranslator]::FromHtml('#F8F0E1')
$ColorRing = [System.Drawing.Color]::FromArgb(64, 248, 240, 225)
$ColorBoard = [System.Drawing.ColorTranslator]::FromHtml('#14211C')
$ColorPaper = [System.Drawing.ColorTranslator]::FromHtml('#F5F0E5')
$ColorInk = [System.Drawing.ColorTranslator]::FromHtml('#24211C')

function New-RoundedRectPath {
    param([single]$X, [single]$Y, [single]$W, [single]$H, [single]$R)
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $rLimit = [Math]::Min([single]($W / 2), [single]($H / 2))
    $r = [Math]::Max([single]0, [Math]::Min([single]$R, [single]$rLimit))
    if ($r -le 0.01) {
        $path.AddRectangle((New-Object System.Drawing.RectangleF($X, $Y, $W, $H)))
        return $path
    }
    $d = [single]($r * 2)
    $path.AddArc([single]$X, [single]$Y, $d, $d, [single]180, [single]90)
    $path.AddArc([single]($X + $W - $d), [single]$Y, $d, $d, [single]270, [single]90)
    $path.AddArc([single]($X + $W - $d), [single]($Y + $H - $d), $d, $d, [single]0, [single]90)
    $path.AddArc([single]$X, [single]($Y + $H - $d), $d, $d, [single]90, [single]90)
    $path.CloseFigure()
    return $path
}

function Get-GlyphPath {
    param(
        [string]$Text,
        [string]$FontFamilyName,
        [int]$Style,
        [single]$BoxSize,
        [single]$EmSize,
        [single]$CenterX,
        [single]$CenterY
    )
    $family = New-Object System.Drawing.FontFamily($FontFamilyName)
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $fmt = New-Object System.Drawing.StringFormat([System.Drawing.StringFormat]::GenericTypographic)
    $origin = New-Object System.Drawing.PointF([single]0, [single]0)
    $path.AddString($Text, $family, $Style, $EmSize, $origin, $fmt)
    $b = $path.GetBounds()
    if ($b.Width -le 0 -or $b.Height -le 0) { return $path }
    $scale = [Math]::Min([single]($BoxSize / $b.Width), [single]($BoxSize / $b.Height))
    $m = New-Object System.Drawing.Drawing2D.Matrix
    $m.Scale([single]$scale, [single]$scale)
    $path.Transform($m)
    $b2 = $path.GetBounds()
    $t = New-Object System.Drawing.Drawing2D.Matrix
    $t.Translate([single]($CenterX - $b2.X - $b2.Width / 2), [single]($CenterY - $b2.Y - $b2.Height / 2))
    $path.Transform($t)
    $m.Dispose()
    $t.Dispose()
    $family.Dispose()
    return $path
}

function New-IconBitmap {
    param([int]$Size)

    if ($Size -le 24) { $ss = 8 }
    elseif ($Size -le 64) { $ss = 4 }
    else { $ss = 2 }
    $S = [single]($Size * $ss)

    $big = New-Object System.Drawing.Bitmap([int]$S, [int]$S, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($big)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    if ($Size -le 24) { $margin = [single]($S * 0.02) } else { $margin = [single]($S * 0.035) }
    $radius = [single]($S * 0.19)
    $w = [single]($S - 2 * $margin)
    $x = [single]$margin
    $y = [single]$margin

    # 朱砂方印底
    $outer = New-RoundedRectPath -X $x -Y $y -W $w -H $w -R $radius
    $sealBrush = New-Object System.Drawing.SolidBrush($ColorSeal)
    $g.FillPath($sealBrush, $outer)

    # 朱砂深内描边（无渐变，实色）
    if ($Size -ge 32) {
        $bw = [single]($S * 0.030)
        $inset = [single]($bw / 2)
        $border = New-RoundedRectPath -X ([single]($x + $inset)) -Y ([single]($y + $inset)) -W ([single]($w - $bw)) -H ([single]($w - $bw)) -R ([single]($radius - $inset))
        $deepPen = New-Object System.Drawing.Pen($ColorSealDeep, $bw)
        $g.DrawPath($deepPen, $border)
        $deepPen.Dispose()
        $border.Dispose()
    }

    # 暖白细内环（印章边栏感）
    if ($Size -ge 32) {
        $rw = [single]($S * 0.018)
        $ri = [single]($S * 0.085)
        $ring = New-RoundedRectPath -X ([single]($x + $ri)) -Y ([single]($y + $ri)) -W ([single]($w - 2 * $ri)) -H ([single]($w - 2 * $ri)) -R ([single]($radius - $ri * 0.5))
        $ringPen = New-Object System.Drawing.Pen($ColorRing, $rw)
        $g.DrawPath($ringPen, $ring)
        $ringPen.Dispose()
        $ring.Dispose()
    }

    # 印文
    $glyphBrush = New-Object System.Drawing.SolidBrush($ColorGlyph)
    if ($Size -le 24) {
        # 小尺寸特化：单「金」粗笔画，保证 16px 仍可辨（完整「鑫」三金在 16px 会糊成一团）
        $box = [single]($S * 0.60)
        $path = Get-GlyphPath -Text '金' -FontFamilyName $FontName -Style ([int][System.Drawing.FontStyle]::Bold) -BoxSize $box -EmSize ([single]200) -CenterX ([single]($S / 2)) -CenterY ([single]($S / 2))
        $g.FillPath($glyphBrush, $path)
        # 额外加粗（外扩 + 内收各一遍，近似加粗描边）
        $boldPen = New-Object System.Drawing.Pen($ColorGlyph, [single]($S * 0.055))
        $boldPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
        $g.DrawPath($boldPen, $path)
        $boldPen.Dispose()
        $path.Dispose()
    } else {
        $box = [single]($S * 0.66)
        $path = Get-GlyphPath -Text '鑫' -FontFamilyName $FontName -Style ([int][System.Drawing.FontStyle]::Bold) -BoxSize $box -EmSize ([single]200) -CenterX ([single]($S / 2)) -CenterY ([single]($S / 2))
        $g.FillPath($glyphBrush, $path)
        if ($Size -le 48) {
            $boldPen = New-Object System.Drawing.Pen($ColorGlyph, [single]($S * 0.018))
            $boldPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
            $g.DrawPath($boldPen, $path)
            $boldPen.Dispose()
        }
        $path.Dispose()
    }

    $sealBrush.Dispose()
    $glyphBrush.Dispose()
    $outer.Dispose()
    $g.Dispose()

    # 高质量缩小到目标像素尺寸
    $out = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $og = [System.Drawing.Graphics]::FromImage($out)
    $og.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $og.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $og.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $og.Clear([System.Drawing.Color]::Transparent)
    $og.DrawImage($big, (New-Object System.Drawing.Rectangle(0, 0, $Size, $Size)), 0, 0, $big.Width, $big.Height, [System.Drawing.GraphicsUnit]::Pixel)
    $og.Dispose()
    $big.Dispose()
    return $out
}

function Get-PngBytes {
    param([System.Drawing.Bitmap]$Bitmap)
    $ms = New-Object System.IO.MemoryStream
    $Bitmap.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bytes = $ms.ToArray()
    $ms.Dispose()
    return $bytes
}

function Get-IcoDibBytes {
    param([System.Drawing.Bitmap]$Bitmap)
    $w = $Bitmap.Width
    $h = $Bitmap.Height
    $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
    $data = $Bitmap.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $stride = $data.Stride
    $raw = New-Object byte[] ($stride * $h)
    [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $raw, 0, $raw.Length)
    $Bitmap.UnlockBits($data)

    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $bw.Write([uint32]40)                # biSize
    $bw.Write([int32]$w)                 # biWidth
    $bw.Write([int32]($h * 2))           # biHeight (XOR + AND)
    $bw.Write([uint16]1)                 # biPlanes
    $bw.Write([uint16]32)                # biBitCount
    $bw.Write([uint32]0)                 # biCompression = BI_RGB
    $bw.Write([uint32]($w * $h * 4))     # biSizeImage
    $bw.Write([int32]0)                  # biXPelsPerMeter
    $bw.Write([int32]0)                  # biYPelsPerMeter
    $bw.Write([uint32]0)                 # biClrUsed
    $bw.Write([uint32]0)                 # biClrImportant
    for ($row = $h - 1; $row -ge 0; $row--) {
        $bw.Write($raw, $row * $stride, $w * 4)
    }
    $maskRow = [int]([Math]::Ceiling($w / 32.0) * 4)
    $mask = New-Object byte[] ($maskRow * $h)
    $bw.Write($mask)
    $bw.Flush()
    $bytes = $ms.ToArray()
    $bw.Dispose()
    $ms.Dispose()
    return $bytes
}

function New-IcoFile {
    param([int[]]$Sizes, [hashtable]$Bitmaps)
    $frames = @()
    foreach ($sz in $Sizes) {
        if ($sz -ge 256) {
            $blob = Get-PngBytes -Bitmap $Bitmaps[$sz]
        } else {
            $blob = Get-IcoDibBytes -Bitmap $Bitmaps[$sz]
        }
        $frames += , @($sz, $blob)
    }
    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    $bw.Write([uint16]0)                 # reserved
    $bw.Write([uint16]1)                 # type = icon
    $bw.Write([uint16]$frames.Count)     # count
    $offset = 6 + 16 * $frames.Count
    foreach ($f in $frames) {
        $sz = [int]$f[0]
        $blob = [byte[]]$f[1]
        $dim = if ($sz -ge 256) { 0 } else { $sz }
        $bw.Write([byte]$dim)            # width
        $bw.Write([byte]$dim)            # height
        $bw.Write([byte]0)               # colorCount
        $bw.Write([byte]0)               # reserved
        $bw.Write([uint16]1)             # planes
        $bw.Write([uint16]32)            # bitCount
        $bw.Write([uint32]$blob.Length)  # bytesInRes
        $bw.Write([uint32]$offset)       # imageOffset
        $offset += $blob.Length
    }
    foreach ($f in $frames) {
        $bw.Write([byte[]]$f[1])
    }
    $bw.Flush()
    $bytes = $ms.ToArray()
    $bw.Dispose()
    $ms.Dispose()
    return $bytes
}

function Write-Preview {
    param([string]$Path, [hashtable]$Bitmaps, [int[]]$Sizes)
    $cell = 176
    $cols = $Sizes.Count
    $pad = 16
    $labelH = 28
    $topH = $cell + $labelH + $pad
    $barH = 84
    $W = $cols * $cell + $pad * 2
    $H = $topH + $barH + $pad

    $canvas = New-Object System.Drawing.Bitmap($W, $H, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($canvas)
    $g.Clear($ColorPaper)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias

    $font = New-Object System.Drawing.Font('Microsoft YaHei UI', [single]11, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    $brush = New-Object System.Drawing.SolidBrush($ColorInk)

    for ($i = 0; $i -lt $Sizes.Count; $i++) {
        $sz = $Sizes[$i]
        $bmp = $Bitmaps[$sz]
        $x = $pad + $i * $cell + [int](($cell - $cell) / 2)
        $y = $pad
        # 展示格：最大 160x160（16px 放大 10x；128px 放大到 160 有非整数倍，仍用最近邻看像素）
        $drawSize = 160
        $dst = New-Object System.Drawing.Rectangle(($x + 8), $y, $drawSize, $drawSize)
        # 背景棋盘格（浅）
        $cellBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 236, 228, 212))
        $g.FillRectangle($cellBrush, $dst)
        $cellBrush.Dispose()
        $g.DrawImage($bmp, $dst, 0, 0, $bmp.Width, $bmp.Height, [System.Drawing.GraphicsUnit]::Pixel)
        $ratio = [Math]::Round($drawSize / $sz, 1)
        $label = "${sz}px (x$ratio)"
        $g.DrawString($label, $font, $brush, [single]($x + 4), [single]($y + $drawSize + 6))
    }

    # 1:1 实际尺寸对照条（深墨松底，模拟标题栏/桌面任务栏观感）
    $barY = $topH
    $barBrush = New-Object System.Drawing.SolidBrush($ColorBoard)
    $g.FillRectangle($barBrush, 0, $barY, $W, $barH)
    $barBrush.Dispose()
    $lightFont = New-Object System.Drawing.Font('Microsoft YaHei UI', [single]11, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    $lightBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#EEE5D2'))
    $g.DrawString('1:1 实际尺寸（深墨松底）', $lightFont, $lightBrush, [single]$pad, [single]($barY + 8))
    $cursorX = $pad
    foreach ($sz in $Sizes) {
        if ($sz -gt 64) { continue }
        $bmp = $Bitmaps[$sz]
        $g.DrawImageUnscaled($bmp, [int]$cursorX, [int]($barY + 32))
        $cursorX += $sz + 20
    }
    $g.DrawString('浅纸底 1:1：', $lightFont, $lightBrush, [single]($cursorX + 10), [single]($barY + 8))
    $paperBrush = New-Object System.Drawing.SolidBrush($ColorPaper)
    $g.FillRectangle($paperBrush, [single]($cursorX), [single]($barY + 28), [single]180, [single]42)
    $paperBrush.Dispose()
    $cursorX += 16
    $darkBrush = New-Object System.Drawing.SolidBrush($ColorInk)
    foreach ($sz in @(16, 24, 32, 48, 64)) {
        $bmp = $Bitmaps[$sz]
        $g.DrawImageUnscaled($bmp, [int]$cursorX, [int]($barY + 32))
        $cursorX += $sz + 16
    }
    $darkBrush.Dispose()

    $g.Dispose()
    $canvas.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    $canvas.Dispose()
    $font.Dispose()
    $brush.Dispose()
    $lightFont.Dispose()
    $lightBrush.Dispose()
}

# ---------------------------------------------------------------------------
# 生成
# ---------------------------------------------------------------------------
$allSizes = @(16, 24, 32, 48, 64, 128, 256)
$bitmaps = @{}
foreach ($sz in $allSizes) {
    $bitmaps[$sz] = New-IconBitmap -Size $sz
}
$bitmaps[512] = New-IconBitmap -Size 512

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$ico = New-IcoFile -Sizes $allSizes -Bitmaps $bitmaps
[System.IO.File]::WriteAllBytes((Join-Path $OutDir 'icon.ico'), $ico)
[System.IO.File]::WriteAllBytes((Join-Path $OutDir '32x32.png'), (Get-PngBytes -Bitmap $bitmaps[32]))
[System.IO.File]::WriteAllBytes((Join-Path $OutDir '128x128.png'), (Get-PngBytes -Bitmap $bitmaps[128]))
[System.IO.File]::WriteAllBytes((Join-Path $OutDir '128x128@2x.png'), (Get-PngBytes -Bitmap $bitmaps[256]))
[System.IO.File]::WriteAllBytes((Join-Path $OutDir 'icon.png'), (Get-PngBytes -Bitmap $bitmaps[512]))

if ($PreviewPath) {
    $previewDir = Split-Path -Parent $PreviewPath
    if ($previewDir) { New-Item -ItemType Directory -Force -Path $previewDir | Out-Null }
    Write-Preview -Path $PreviewPath -Bitmaps $bitmaps -Sizes $allSizes
    Write-Host "preview written: $PreviewPath"
}

foreach ($b in $bitmaps.Values) { $b.Dispose() }
Write-Host "icons written to $OutDir (font: $FontName)"
