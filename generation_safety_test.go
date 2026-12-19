package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// newGenerateTestServer wires a Store and AppServer against a mock upstream, without the file logger.
// Test images stay below the smallest thumbnail size, so thumbnail prewarming writes nothing.
func newGenerateTestServer(t *testing.T, upstreamURL string, mutate func(*AppConfig)) (*Store, *httptest.Server) {
	t.Helper()
	store, err := NewStore(filepath.Join(t.TempDir(), "duomi_data"))
	if err != nil {
		t.Fatalf("NewStore failed: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cfg := store.GetConfig()
	cfg.APIKey = "duomi-test-key"
	cfg.BaseURL = upstreamURL
	if mutate != nil {
		mutate(&cfg)
	}
	if err := store.SaveConfig(cfg); err != nil {
		t.Fatalf("SaveConfig failed: %v", err)
	}
	appSrv := NewAppServerWithLogger(store, NewDuomiClient(), nil)
	ts := httptest.NewServer(appSrv.Handler())
	t.Cleanup(ts.Close)
	return store, ts
}

func postGenerate(t *testing.T, ts *httptest.Server, body map[string]any) (int, []byte) {
	t.Helper()
	raw, _ := json.Marshal(body)
	resp, err := http.Post(ts.URL+"/api/generate", "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("POST /api/generate failed: %v", err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, out
}

func TestSubmitRetryNeverResendsAmbiguousFailures(t *testing.T) {
	for _, status := range []int{http.StatusBadGateway, http.StatusGatewayTimeout} {
		var posts atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			posts.Add(1)
			http.Error(w, "gateway trouble", status)
		}))
		_, err := NewDuomiClient().CreateTaskDetailed(context.Background(), upstream.URL, "k", CreateImageRequest{
			Model: "gpt-image-2.6-flare", Prompt: "p", DisableCompatFallback: true,
		})
		upstream.Close()
		if err == nil {
			t.Fatalf("HTTP %d: expected an error", status)
		}
		if got := posts.Load(); got != 1 {
			t.Fatalf("HTTP %d may already be billed upstream and must not be resent, got %d POSTs", status, got)
		}
	}

	// 503 is an explicit refusal, so it is still retried and can then succeed.
	var posts atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if posts.Add(1) == 1 {
			http.Error(w, "busy", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"after-503"}`))
	}))
	defer upstream.Close()
	res, err := NewDuomiClient().CreateTaskDetailed(context.Background(), upstream.URL, "k", CreateImageRequest{
		Model: "gpt-image-2.6-flare", Prompt: "p", DisableCompatFallback: true,
	})
	if err != nil || res.TaskID != "after-503" || posts.Load() != 2 {
		t.Fatalf("expected one retry after 503: res=%+v err=%v posts=%d", res, err, posts.Load())
	}
}

func TestIsTransientSubmitFailureNetworkErrors(t *testing.T) {
	// Connection refused happens before anything is sent: safe to retry.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	closedAddr := ln.Addr().String()
	_ = ln.Close()
	_, dialErr := http.Post("http://"+closedAddr+"/v1/images/generations", "application/json", strings.NewReader("{}"))
	if dialErr == nil || !isTransientSubmitFailure(0, fmt.Errorf("请求多米 API 失败: %w", dialErr)) {
		t.Fatalf("connection refused should be retried, err=%v", dialErr)
	}

	// A response-header timeout fires after the request was written: upstream may hold the task.
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(300 * time.Millisecond)
	}))
	defer slow.Close()
	cli := &http.Client{Transport: &http.Transport{ResponseHeaderTimeout: 50 * time.Millisecond}}
	_, timeoutErr := cli.Post(slow.URL, "application/json", strings.NewReader("{}"))
	if timeoutErr == nil || isTransientSubmitFailure(0, fmt.Errorf("请求多米 API 失败: %w", timeoutErr)) {
		t.Fatalf("header timeout must not be retried, err=%v", timeoutErr)
	}

	if !isTransientSubmitFailure(0, fmt.Errorf("wrap: %w", &net.DNSError{Err: "no such host", Name: "x.invalid"})) {
		t.Fatalf("DNS failure should be retried")
	}
	if isTransientSubmitFailure(0, fmt.Errorf("wrap: %w", io.ErrUnexpectedEOF)) {
		t.Fatalf("EOF after send must not be retried")
	}
}

func TestLocalFileTagKeepsLongIDsDistinct(t *testing.T) {
	if got := localFileTag("abc-123"); got != "abc-123" {
		t.Fatalf("short ids should stay readable, got %q", got)
	}
	a := localFileTag("sync_1766000000000000001_1")
	b := localFileTag("sync_1766000000000000002_2")
	if a == b || len(a) != 12 || !strings.HasPrefix(a, "sync") {
		t.Fatalf("long ids sharing a prefix must map to distinct 12-char tags, got %q and %q", a, b)
	}
}

func TestReadBodyCappedRejectsOversizedBody(t *testing.T) {
	if b, err := readBodyCapped(strings.NewReader("0123456789"), 10); err != nil || string(b) != "0123456789" {
		t.Fatalf("body at the limit should be read whole: %q %v", b, err)
	}
	if _, err := readBodyCapped(strings.NewReader("0123456789X"), 10); err == nil {
		t.Fatalf("body over the limit must fail instead of being silently truncated")
	}
}

func TestGenerateSavesInlineB64UniquelyWithoutAutoDownload(t *testing.T) {
	const n = 3
	var pngs [n][]byte
	for i := range pngs {
		pngs[i] = makeSyntheticPNG(t, 16+i, 16)
	}
	var posts atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/images/generations" {
			http.NotFound(w, r)
			return
		}
		idx := int(posts.Add(1)-1) % n
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]any{{"b64_json": base64.StdEncoding.EncodeToString(pngs[idx])}},
		})
	}))
	defer upstream.Close()

	store, ts := newGenerateTestServer(t, upstream.URL, func(c *AppConfig) { c.AutoDownload = false })
	status, body := postGenerate(t, ts, map[string]any{"prompt": "inline", "size": "1:1", "n": n})
	if status != http.StatusOK {
		t.Fatalf("generate failed: %d %s", status, body)
	}
	var out struct {
		Records []TaskRecord `json:"records"`
	}
	if err := json.Unmarshal(body, &out); err != nil || len(out.Records) != n {
		t.Fatalf("expected %d records, got %d (%v): %s", n, len(out.Records), err, body)
	}

	seenIDs := map[string]bool{}
	seenFiles := map[string]bool{}
	seenContent := map[string]bool{}
	for _, rec := range out.Records {
		if rec.State != "succeeded" || len(rec.Images) != 1 || rec.Images[0].LocalFile == "" {
			t.Fatalf("inline b64 image must be saved even with auto-download off: %+v", rec)
		}
		seenIDs[rec.ID] = true
		seenFiles[rec.Images[0].LocalFile] = true
		data, err := os.ReadFile(filepath.Join(store.ImagesDir(), rec.Images[0].LocalFile))
		if err != nil {
			t.Fatalf("saved image missing: %v", err)
		}
		seenContent[string(data)] = true
	}
	if len(seenIDs) != n || len(seenFiles) != n || len(seenContent) != n {
		t.Fatalf("each slot needs its own id, file and image: ids=%d files=%d contents=%d", len(seenIDs), len(seenFiles), len(seenContent))
	}
}

func TestGenerateRefusesUnrecoverableRefImage(t *testing.T) {
	var posts atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		posts.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"should-not-be-created"}`))
	}))
	defer upstream.Close()
	brokenHost := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "host down", http.StatusInternalServerError)
	}))
	defer brokenHost.Close()

	store, ts := newGenerateTestServer(t, upstream.URL, func(c *AppConfig) {
		c.RefImageMode = "upload"
		c.ImageHostProvider = "custom"
		c.CustomUploadURL = brokenHost.URL + "/upload"
	})
	refsDir := filepath.Join(store.ImagesDir(), "refs")
	if err := os.MkdirAll(refsDir, 0755); err != nil {
		t.Fatalf("mkdir refs: %v", err)
	}
	if err := os.WriteFile(filepath.Join(refsDir, "kept.png"), makeSyntheticPNG(t, 32, 32), 0644); err != nil {
		t.Fatalf("write ref: %v", err)
	}

	cases := []struct {
		name     string
		localRef string
		status   int
	}{
		{"local file gone", "refs/missing.png", http.StatusBadRequest},
		{"image host down", "refs/kept.png", http.StatusBadGateway},
	}
	for _, tc := range cases {
		status, body := postGenerate(t, ts, map[string]any{
			"prompt":    "retry with ref",
			"size":      "1:1",
			"n":         1,
			"ref_mode":  "upload",
			"image":     []string{""},
			"ref_items": []map[string]any{{"value": "", "local_ref": tc.localRef, "label": "参考图1"}},
		})
		if status != tc.status || !strings.Contains(string(body), "参考图1") {
			t.Fatalf("%s: expected HTTP %d naming the ref, got %d: %s", tc.name, tc.status, status, body)
		}
	}
	if got := posts.Load(); got != 0 {
		t.Fatalf("no task may be submitted without its reference image, got %d POSTs", got)
	}
}
