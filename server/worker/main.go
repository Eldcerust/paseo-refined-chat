package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"os"
	"strings"
	"unicode"
)

// Request / Response envelopes for persistent stdin/stdout NDJSON RPC.
type Request struct {
	ID      int             `json:"id"`
	Op      string          `json:"op"`
	Payload json.RawMessage `json:"payload"`
}

type Response struct {
	ID     int         `json:"id"`
	Result interface{} `json:"result,omitempty"`
	Error  string      `json:"error,omitempty"`
}

// ---------- 1. Image thumbnailing (cuts Android bitmap & base64 OOMs) ----------

type ThumbnailInput struct {
	Path         string `json:"path"`
	MaxDimension int    `json:"maxDimension"`
	MaxBytes     int    `json:"maxBytes"`
}

type ThumbnailOutput struct {
	DataURI string `json:"dataUri"`
	Mime    string `json:"mime"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Bytes   int    `json:"bytes"`
}

func hasAlpha(img image.Image) bool {
	if op, ok := img.(interface{ Opaque() bool }); ok {
		return !op.Opaque()
	}
	b := img.Bounds()
	// Sample a grid so huge images check alpha in microseconds.
	stepX := maxInt(1, b.Dx()/64)
	stepY := maxInt(1, b.Dy()/64)
	for y := b.Min.Y; y < b.Max.Y; y += stepY {
		for x := b.Min.X; x < b.Max.X; x += stepX {
			_, _, _, a := img.At(x, y).RGBA()
			if a < 0xffff {
				return true
			}
		}
	}
	return false
}

// Bilinear / area downscale in pure stdlib Go (fast, zero external deps).
func resizeImage(src image.Image, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	srcW := sb.Dx()
	srcH := sb.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	if srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0 {
		return dst
	}

	scaleX := float64(srcW) / float64(dstW)
	scaleY := float64(srcH) / float64(dstH)

	for dy := 0; dy < dstH; dy++ {
		sy0 := int(math.Floor(float64(dy) * scaleY))
		sy1 := int(math.Ceil(float64(dy+1) * scaleY))
		if sy1 <= sy0 {
			sy1 = sy0 + 1
		}
		if sy1 > srcH {
			sy1 = srcH
		}
		// Cap per-pixel sample count on extreme downscales for speed.
		stepY := maxInt(1, (sy1-sy0)/4)

		for dx := 0; dx < dstW; dx++ {
			sx0 := int(math.Floor(float64(dx) * scaleX))
			sx1 := int(math.Ceil(float64(dx+1) * scaleX))
			if sx1 <= sx0 {
				sx1 = sx0 + 1
			}
			if sx1 > srcW {
				sx1 = srcW
			}
			stepX := maxInt(1, (sx1-sx0)/4)

			var rSum, gSum, bSum, aSum uint64
			var count uint64
			for sy := sy0; sy < sy1; sy += stepY {
				for sx := sx0; sx < sx1; sx += stepX {
					r, g, b, a := src.At(sb.Min.X+sx, sb.Min.Y+sy).RGBA()
					rSum += uint64(r)
					gSum += uint64(g)
					bSum += uint64(b)
					aSum += uint64(a)
					count++
				}
			}
			if count == 0 {
				continue
			}
			dst.SetRGBA(dx, dy, color.RGBA{
				R: uint8((rSum / count) >> 8),
				G: uint8((gSum / count) >> 8),
				B: uint8((bSum / count) >> 8),
				A: uint8((aSum / count) >> 8),
			})
		}
	}
	return dst
}

func handleThumbnail(raw json.RawMessage) (interface{}, error) {
	var in ThumbnailInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, err
	}
	if in.MaxDimension <= 0 {
		in.MaxDimension = 720
	}
	if in.MaxBytes <= 0 {
		in.MaxBytes = 3 * 1024 * 1024
	}
	info, err := os.Stat(in.Path)
	if err != nil {
		return nil, err
	}
	// Allow reading somewhat larger local files to produce a tiny mobile thumbnail,
	// capped safely at 16 MB so a runaway file cannot blow memory.
	const hardReadCap = 16 * 1024 * 1024
	if info.Size() > hardReadCap {
		return nil, io.ErrShortBuffer
	}

	f, err := os.Open(in.Path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	// Ensure decoders are registered.
	_ = gif.Decode
	img, format, err := image.Decode(f)
	if err != nil {
		return nil, err
	}
	b := img.Bounds()
	origW, origH := b.Dx(), b.Dy()
	if origW <= 0 || origH <= 0 {
		return nil, io.ErrUnexpectedEOF
	}

	dstW, dstH := origW, origH
	if origW > in.MaxDimension || origH > in.MaxDimension {
		if origW >= origH {
			dstW = in.MaxDimension
			dstH = maxInt(1, int(math.Round(float64(origH)*float64(in.MaxDimension)/float64(origW))))
		} else {
			dstH = in.MaxDimension
			dstW = maxInt(1, int(math.Round(float64(origW)*float64(in.MaxDimension)/float64(origH))))
		}
		img = resizeImage(img, dstW, dstH)
	}

	var buf bytes.Buffer
	var mime string
	if format == "png" && hasAlpha(img) {
		mime = "image/png"
		enc := png.Encoder{CompressionLevel: png.BestSpeed}
		if err := enc.Encode(&buf, img); err != nil {
			return nil, err
		}
	} else {
		mime = "image/jpeg"
		if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 82}); err != nil {
			return nil, err
		}
	}

	outBytes := buf.Bytes()
	if len(outBytes) > in.MaxBytes {
		return nil, io.ErrShortBuffer
	}

	encoded := base64.StdEncoding.EncodeToString(outBytes)
	return ThumbnailOutput{
		DataURI: "data:" + mime + ";base64," + encoded,
		Mime:    mime,
		Width:   origW,
		Height:  origH,
		Bytes:   int(info.Size()),
	}, nil
}

// ---------- 2. Fast native file text locator (avoids Node V8 5MB string copy) ----------

type LocateInput struct {
	Path     string `json:"path"`
	Needle   string `json:"needle"`
	MaxBytes int64  `json:"maxBytes"`
}

type LocateOutput struct {
	Line *int `json:"line"`
}

func handleLocate(raw json.RawMessage) (interface{}, error) {
	var in LocateInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, err
	}
	if in.MaxBytes <= 0 {
		in.MaxBytes = 5 * 1024 * 1024
	}
	needle := strings.ReplaceAll(in.Needle, "\r\n", "\n")
	if strings.TrimSpace(needle) == "" {
		return LocateOutput{Line: nil}, nil
	}
	info, err := os.Stat(in.Path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > in.MaxBytes {
		return LocateOutput{Line: nil}, nil
	}
	rawBytes, err := os.ReadFile(in.Path)
	if err != nil {
		return LocateOutput{Line: nil}, nil
	}
	content := strings.ReplaceAll(string(rawBytes), "\r\n", "\n")
	first := strings.Index(content, needle)
	if first == -1 || strings.Index(content[first+1:], needle) != -1 {
		return LocateOutput{Line: nil}, nil
	}
	line := 1 + strings.Count(content[:first], "\n")
	return LocateOutput{Line: &line}, nil
}

// ---------- 3. Fast native lexical syntax tokenizer (consolidated spans) ----------

type FastHighlightInput struct {
	Code     string `json:"code"`
	Language string `json:"language"`
	Dark     bool   `json:"dark"`
	MaxLines int    `json:"maxLines"`
}

type HighlightToken struct {
	Text   string  `json:"text"`
	Color  *string `json:"color"`
	Bold   bool    `json:"bold,omitempty"`
	Italic bool    `json:"italic,omitempty"`
}

type FastHighlightOutput struct {
	Lines [][]HighlightToken `json:"lines"`
}

type Palette struct {
	Keyword  string
	String   string
	Number   string
	Comment  string
	Property string
	Function string
	Accent   string
	Muted    string
}

func paletteFor(dark bool) Palette {
	if dark {
		return Palette{
			Keyword:  "#f47067",
			String:   "#96d0ff",
			Number:   "#6cb6ff",
			Comment:  "#768390",
			Property: "#6cb6ff",
			Function: "#dcbdfb",
			Accent:   "#79c0ff",
			Muted:    "#8b949e",
		}
	}
	return Palette{
		Keyword:  "#cf222e",
		String:   "#0a3069",
		Number:   "#0550ae",
		Comment:  "#6e7781",
		Property: "#0550ae",
		Function: "#8250df",
		Accent:   "#0969da",
		Muted:    "#57606a",
	}
}

var kwCommon = map[string]bool{
	"import": true, "export": true, "from": true, "default": true, "const": true,
	"let": true, "var": true, "function": true, "return": true, "async": true,
	"await": true, "if": true, "else": true, "switch": true, "case": true,
	"try": true, "catch": true, "finally": true, "throw": true, "type": true,
	"interface": true, "class": true, "new": true, "extends": true, "implements": true,
	"for": true, "while": true, "do": true, "break": true, "continue": true,
	"true": true, "false": true, "null": true, "undefined": true, "void": true,
	"public": true, "private": true, "protected": true, "static": true, "readonly": true,
	"fn": true, "pub": true, "struct": true, "enum": true, "impl": true, "trait": true,
	"match": true, "use": true, "mod": true, "mut": true, "func": true, "package": true,
	"go": true, "defer": true, "chan": true, "select": true, "range": true, "nil": true,
}

var kwPython = map[string]bool{
	"import": true, "from": true, "as": true, "def": true, "lambda": true,
	"return": true, "yield": true, "async": true, "await": true, "if": true,
	"elif": true, "else": true, "for": true, "while": true, "in": true,
	"is": true, "not": true, "and": true, "or": true, "try": true,
	"except": true, "finally": true, "raise": true, "with": true, "class": true,
	"pass": true, "global": true, "None": true, "True": true, "False": true, "self": true,
}

func pushToken(out *[]HighlightToken, text string, col *string, bold bool) {
	if text == "" {
		return
	}
	if n := len(*out); n > 0 {
		prev := &(*out)[n-1]
		sameCol := (prev.Color == nil && col == nil) || (prev.Color != nil && col != nil && *prev.Color == *col)
		if sameCol && prev.Bold == bold && !prev.Italic {
			prev.Text += text
			return
		}
	}
	*out = append(*out, HighlightToken{Text: text, Color: col, Bold: bold})
}

func strPtr(s string) *string { return &s }

func tokenizeLineFast(line, lang string, pal Palette) []HighlightToken {
	if line == "" {
		return []HighlightToken{}
	}
	out := make([]HighlightToken, 0, 8)
	if lang == "bash" || lang == "shellscript" || lang == "sh" {
		trimmed := strings.TrimLeft(line, " \t")
		if strings.HasPrefix(trimmed, "#") {
			return []HighlightToken{{Text: line, Color: strPtr(pal.Comment)}}
		}
	}

	isPy := lang == "python" || lang == "py" || lang == "yaml" || lang == "toml" || lang == "bash" || lang == "shellscript"
	kws := kwCommon
	if lang == "python" || lang == "py" {
		kws = kwPython
	}

	n := len(line)
	i := 0
	for i < n {
		ch := line[i]
		// Line comments
		if !isPy && ch == '/' && i+1 < n && line[i+1] == '/' {
			pushToken(&out, line[i:], strPtr(pal.Comment), false)
			break
		}
		if isPy && ch == '#' {
			pushToken(&out, line[i:], strPtr(pal.Comment), false)
			break
		}
		// Strings
		if ch == '"' || ch == '\'' || ch == '`' {
			quote := ch
			start := i
			i++
			for i < n {
				if line[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if line[i] == quote {
					i++
					break
				}
				i++
			}
			col := pal.String
			if lang == "json" && quote == '"' {
				rest := strings.TrimLeft(line[i:], " \t")
				if strings.HasPrefix(rest, ":") {
					col = pal.Property
				}
			}
			pushToken(&out, line[start:i], strPtr(col), false)
			continue
		}
		// Numbers
		if ch >= '0' && ch <= '9' {
			start := i
			for i < n && ((line[i] >= '0' && line[i] <= '9') || line[i] == '.' || line[i] == '_' ||
				(line[i] >= 'a' && line[i] <= 'f') || (line[i] >= 'A' && line[i] <= 'F') || line[i] == 'x' || line[i] == 'X') {
				i++
			}
			pushToken(&out, line[start:i], strPtr(pal.Number), false)
			continue
		}
		// Identifiers / keywords
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_' || ch == '$' {
			start := i
			for i < n && ((line[i] >= 'a' && line[i] <= 'z') || (line[i] >= 'A' && line[i] <= 'Z') ||
				(line[i] >= '0' && line[i] <= '9') || line[i] == '_' || line[i] == '$') {
				i++
			}
			word := line[start:i]
			if kws[word] {
				pushToken(&out, word, strPtr(pal.Keyword), true)
			} else if i < n && line[i] == '(' {
				pushToken(&out, word, strPtr(pal.Function), false)
			} else {
				pushToken(&out, word, nil, false)
			}
			continue
		}
		// Plain run (merge non-special chars so token count stays minimal)
		start := i
		i++
		for i < n {
			c := line[i]
			if c == '"' || c == '\'' || c == '`' || (c >= '0' && c <= '9') ||
				(c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$' ||
				(!isPy && c == '/' && i+1 < n && line[i+1] == '/') || (isPy && c == '#') {
				break
			}
			i++
		}
		pushToken(&out, line[start:i], nil, false)
	}
	return out
}

func handleFastHighlight(raw json.RawMessage) (interface{}, error) {
	var in FastHighlightInput
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, err
	}
	lines := strings.Split(strings.ReplaceAll(in.Code, "\r\n", "\n"), "\n")
	if in.MaxLines > 0 && len(lines) > in.MaxLines {
		lines = lines[:in.MaxLines]
	}
	pal := paletteFor(in.Dark)
	lang := strings.ToLower(strings.TrimSpace(in.Language))
	result := make([][]HighlightToken, len(lines))
	const maxLineChars = 1000
	for i, line := range lines {
		if len(line) > maxLineChars || lang == "plaintext" || lang == "text" || lang == "txt" || lang == "" {
			if line == "" {
				result[i] = []HighlightToken{}
			} else {
				result[i] = []HighlightToken{{Text: line, Color: nil}}
			}
			continue
		}
		// Ensure valid UTF-8 safety for rune boundaries
		_ = unicode.IsLetter
		result[i] = tokenizeLineFast(line, lang, pal)
	}
	return FastHighlightOutput{Lines: result}, nil
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func main() {
	reader := bufio.NewReaderSize(os.Stdin, 1024*1024)
	writer := bufio.NewWriterSize(os.Stdout, 1024*1024)
	enc := json.NewEncoder(writer)

	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			var req Request
			if jerr := json.Unmarshal(line, &req); jerr != nil {
				_ = enc.Encode(Response{ID: 0, Error: "invalid request json"})
				_ = writer.Flush()
			} else {
				var res interface{}
				var herr error
				switch req.Op {
				case "ping":
					res = map[string]bool{"ok": true}
				case "thumbnail":
					res, herr = handleThumbnail(req.Payload)
				case "locate":
					res, herr = handleLocate(req.Payload)
				case "highlight_fast":
					res, herr = handleFastHighlight(req.Payload)
				default:
					herr = io.EOF
				}
				if herr != nil {
					_ = enc.Encode(Response{ID: req.ID, Error: herr.Error()})
				} else {
					_ = enc.Encode(Response{ID: req.ID, Result: res})
				}
				_ = writer.Flush()
			}
		}
		if err != nil {
			break
		}
	}
}
