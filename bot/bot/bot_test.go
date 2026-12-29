package bot

import (
	"context"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
)

const testToken = "123456:not-a-real-token"

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func botWith(rt roundTrip) *Bot {
	b := New(testToken, 1)
	b.client = &http.Client{Transport: rt}
	return b
}

var errNetwork = errors.New("connection reset")

func assertNoToken(t *testing.T, err error) {
	t.Helper()
	if err == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(err.Error(), testToken) {
		t.Errorf("error holds the bot token: %v", err)
	}
}

func TestAPICallErrorHidesToken(t *testing.T) {
	b := botWith(func(*http.Request) (*http.Response, error) { return nil, errNetwork })
	_, err := b.apiCall(context.Background(), "getUpdates", nil)
	assertNoToken(t, err)
	if !errors.Is(err, errNetwork) {
		t.Errorf("the cause is lost: %v", err)
	}
}

func TestDownloadErrorHidesToken(t *testing.T) {
	url := "https://api.telegram.org/file/bot" + testToken + "/photo.jpg"
	dest := filepath.Join(t.TempDir(), "photo.jpg")

	b := botWith(func(*http.Request) (*http.Response, error) { return nil, errNetwork })
	assertNoToken(t, b.DownloadFile(url, dest))

	b = botWith(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader(""))}, nil
	})
	assertNoToken(t, b.DownloadFile(url, dest))
}
