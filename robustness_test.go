package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestTaskFailureTextIgnoresEnvelopeSuccess(t *testing.T) {
	raw := []byte(`{"code":200,"msg":"success","data":{"status":"failed","data":{"fail_reason":"内容违规"}}}`)
	resp, err := parseTaskQueryResponse(raw, "x")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if resp.State != "failed" {
		t.Fatalf("expected failed state, got %q", resp.State)
	}
	if got := TaskFailureText(resp.Reason, resp.Message, resp.Data.Description); got != "内容违规" {
		t.Fatalf("expected the nested fail_reason, got %q (message=%q reason=%q)", got, resp.Message, resp.Reason)
	}

	if got := TaskFailureText("content_policy", "Your prompt was rejected", ""); got != "content_policy（Your prompt was rejected）" {
		t.Fatalf("distinct reason and message should both be kept, got %q", got)
	}
	if got := TaskFailureText("", "success", "上游描述"); got != "上游描述" {
		t.Fatalf("success text must not become the error, got %q", got)
	}
}

func TestSaveConfigConcurrentWritesMatchMemory(t *testing.T) {
	store, err := NewStore(filepath.Join(t.TempDir(), "duomi_data"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer store.Close()

	var wg sync.WaitGroup
	for i := 0; i < 24; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			cfg := store.GetConfig()
			cfg.BaseURL = fmt.Sprintf("https://example-%d.test", i)
			_ = store.SaveConfig(cfg)
		}(i)
	}
	wg.Wait()

	data, err := os.ReadFile(store.configPath)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	var onDisk AppConfig
	if err := json.Unmarshal(data, &onDisk); err != nil {
		t.Fatalf("decode config: %v", err)
	}
	if onDisk.BaseURL != store.GetConfig().BaseURL {
		t.Fatalf("config.json holds %q but memory holds %q", onDisk.BaseURL, store.GetConfig().BaseURL)
	}
}

func TestRecordPersistFailureIsReportedAndRetried(t *testing.T) {
	oldDelay := persistRetryDelay
	persistRetryDelay = 50 * time.Millisecond
	defer func() { persistRetryDelay = oldDelay }()

	store, err := NewStore(filepath.Join(t.TempDir(), "duomi_data"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer store.Close()

	events := make(chan string, 8)
	store.SetPersistErrorHook(func(msg string) { events <- msg })

	// A non-empty directory where records.json belongs makes every atomic rename fail.
	_ = os.Remove(store.recordPath)
	if err := os.MkdirAll(filepath.Join(store.recordPath, "blocker"), 0755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	_ = store.UpsertRecord(&TaskRecord{ID: "persist-1", State: "pending", Prompt: "p"})

	waitEvent := func(wantErr bool) {
		t.Helper()
		deadline := time.After(10 * time.Second)
		for {
			select {
			case msg := <-events:
				if (msg != "") == wantErr {
					return
				}
			case <-deadline:
				t.Fatalf("timed out waiting for persist status (wantErr=%v), PersistError=%q", wantErr, store.PersistError())
			}
		}
	}
	waitEvent(true)
	if store.PersistError() == "" {
		t.Fatalf("PersistError should report the failed write")
	}

	// Once the disk is writable again the loop retries by itself, with no new mutation.
	if err := os.RemoveAll(store.recordPath); err != nil {
		t.Fatalf("remove blocker: %v", err)
	}
	waitEvent(false)
	data, err := os.ReadFile(store.recordPath)
	if err != nil || !strings.Contains(string(data), "persist-1") {
		t.Fatalf("records.json should hold the record after the retry: %v %s", err, data)
	}
}

// pngHeaderOnly returns a PNG whose IHDR claims w x h pixels but that carries no pixel data, like a
// decompression bomb: decoding it fully would allocate w*h*4 bytes before failing.
func pngHeaderOnly(w, h uint32) []byte {
	var buf bytes.Buffer
	buf.WriteString("\x89PNG\r\n\x1a\n")
	writeChunk := func(typ string, data []byte) {
		_ = binary.Write(&buf, binary.BigEndian, uint32(len(data)))
		buf.WriteString(typ)
		buf.Write(data)
		crc := crc32.NewIEEE()
		crc.Write([]byte(typ))
		crc.Write(data)
		_ = binary.Write(&buf, binary.BigEndian, crc.Sum32())
	}
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:], w)
	binary.BigEndian.PutUint32(ihdr[4:], h)
	ihdr[8], ihdr[9] = 8, 6 // 8-bit RGBA
	writeChunk("IHDR", ihdr)
	writeChunk("IDAT", []byte{0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01})
	writeChunk("IEND", nil)
	return buf.Bytes()
}

func TestOversizedImagesAreNotDecoded(t *testing.T) {
	bomb := pngHeaderOnly(12000, 5000) // 60MP: a full decode would allocate ~240MB
	imagesDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(imagesDir, "bomb.png"), bomb, 0644); err != nil {
		t.Fatalf("write: %v", err)
	}
	tc := NewThumbnailCache(imagesDir, t.TempDir(), nil)

	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	served, isThumb, err := tc.EnsureThumbnail("bomb.png", 480)
	_, _, _, _, compressErr := CompressImageBytesToBase64(bomb, 1536, 85)
	runtime.ReadMemStats(&after)

	if err != nil || isThumb || filepath.Base(served) != "bomb.png" {
		t.Fatalf("oversized image should be served as the original: %q %v %v", served, isThumb, err)
	}
	if compressErr == nil {
		t.Fatalf("compressing an oversized image should fail with a clear error")
	}
	if grew := after.TotalAlloc - before.TotalAlloc; grew > 64<<20 {
		t.Fatalf("oversized image was decoded anyway: %d MB allocated", grew>>20)
	}
}

func TestSyncRemovesImagesOfRecordDeletedMidDownload(t *testing.T) {
	var store *Store
	var upstreamURL string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/tasks/del-1":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id": "del-1", "state": "succeeded", "progress": 100,
				"data": map[string]any{"images": []map[string]any{{"url": upstreamURL + "/out.png"}}},
			})
		case "/out.png":
			// The user deletes the card while its image is downloading.
			_ = store.DeleteRecord("del-1", true)
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(makeSyntheticPNG(t, 64, 64))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	upstreamURL = upstream.URL

	var err error
	store, err = NewStore(filepath.Join(t.TempDir(), "duomi_data"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer store.Close()
	cfg := store.GetConfig()
	cfg.APIKey = "k"
	cfg.BaseURL = upstream.URL
	_ = store.SaveConfig(cfg)
	_ = store.UpsertRecord(&TaskRecord{ID: "del-1", State: "running", Prompt: "p"})

	appSrv := NewAppServerWithLogger(store, NewDuomiClient(), nil)
	if _, done, err := appSrv.syncTaskOnceInternal(context.Background(), "del-1", true, false, nil); err != nil || !done {
		t.Fatalf("sync: done=%v err=%v", done, err)
	}

	entries, _ := os.ReadDir(store.ImagesDir())
	for _, e := range entries {
		if !e.IsDir() {
			t.Fatalf("image of a deleted record left behind: %s", e.Name())
		}
	}
}

func TestBeginShutdownEndsSSEStreams(t *testing.T) {
	store, err := NewStore(filepath.Join(t.TempDir(), "duomi_data"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer store.Close()
	appSrv := NewAppServerWithLogger(store, NewDuomiClient(), nil)
	ts := httptest.NewServer(appSrv.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/api/events")
	if err != nil {
		t.Fatalf("GET /api/events: %v", err)
	}
	defer resp.Body.Close()
	reader := bufio.NewReader(resp.Body)
	if line, err := reader.ReadString('\n'); err != nil || !strings.Contains(line, `"connected"`) {
		t.Fatalf("expected connected event, got %q %v", line, err)
	}

	appSrv.BeginShutdown()
	done := make(chan struct{})
	go func() {
		for {
			if _, err := reader.ReadString('\n'); err != nil {
				close(done)
				return
			}
		}
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatalf("SSE stream stayed open after BeginShutdown")
	}
}

func TestCLISavesInlineImagesWithoutPolling(t *testing.T) {
	png := makeSyntheticPNG(t, 24, 24)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			// The synthetic sync_ id must never be polled.
			http.Error(w, "unexpected poll "+r.URL.Path, http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]any{{"b64_json": base64.StdEncoding.EncodeToString(png)}},
		})
	}))
	defer upstream.Close()

	store, err := NewStore(filepath.Join(t.TempDir(), "duomi_data"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer store.Close()
	cfg := store.GetConfig()
	cfg.APIKey = "k"
	cfg.BaseURL = upstream.URL
	cfg.PollTimeout = 30
	_ = store.SaveConfig(cfg)

	start := time.Now()
	runCLI(store, NewDuomiClient(), nil, store.GetConfig(), cliOptions{prompt: "cli inline", model: "gpt-image-2.6-flare", size: "1:1", n: 1})
	if time.Since(start) > 10*time.Second {
		t.Fatalf("CLI kept polling a synchronous result")
	}

	var found *TaskRecord
	for _, rec := range store.ListRecords() {
		if rec.Prompt == "cli inline" {
			found = rec
		}
	}
	if found == nil || found.State != "succeeded" || len(found.Images) != 1 || found.Images[0].LocalFile == "" {
		t.Fatalf("CLI should record the inline image as succeeded: %+v", found)
	}
	if _, err := os.Stat(filepath.Join(store.ImagesDir(), found.Images[0].LocalFile)); err != nil {
		t.Fatalf("inline image not saved: %v", err)
	}
}

func TestAnalyticsSummaryCoversWholeHistory(t *testing.T) {
	store, err := NewStore(filepath.Join(t.TempDir(), "duomi_data"))
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	defer store.Close()
	base := time.Now().Unix() - 10_000
	for i := 0; i < 120; i++ {
		rec := &TaskRecord{ID: fmt.Sprintf("a-%03d", i), Model: "gpt-image-2.6-flare", Prompt: "p", CreateTime: base + int64(i)}
		switch {
		case i < 3:
			rec.State = "running"
		case i < 13:
			rec.State = "failed"
		default:
			rec.State, rec.DurationMs = "succeeded", 20_000
		}
		_ = store.UpsertRecord(rec)
	}
	_ = store.UpsertRecord(&TaskRecord{ID: "z-other", Model: "other-model", State: "succeeded", Prompt: "p", CreateTime: base + 500})

	sum := store.AnalyticsSummary()
	if sum.Total != 121 || len(sum.Active) != 3 || sum.FailedCount != 10 || sum.SucceededCount != 108 {
		t.Fatalf("unexpected totals: total=%d active=%d failed=%d succeeded=%d", sum.Total, len(sum.Active), sum.FailedCount, sum.SucceededCount)
	}
	if sum.AvgSec != 20 || sum.SuccessRate != 92 || len(sum.Recent) != analyticsRecentCount {
		t.Fatalf("unexpected figures: avg=%d rate=%d recent=%d", sum.AvgSec, sum.SuccessRate, len(sum.Recent))
	}
	if sum.EstimatedCostRMB != 6.50 { // 107 × 0.06 + 1 × 0.08
		t.Fatalf("unexpected cost: %v", sum.EstimatedCostRMB)
	}
	if len(sum.ModelRows) != 2 || sum.ModelRows[0].Model != "gpt-image-2.6-flare" || sum.ModelRows[0].Count != 120 {
		t.Fatalf("unexpected model rows: %+v", sum.ModelRows)
	}
}
