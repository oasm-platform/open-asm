package runtime

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/docker/docker/client"
)

// Jobs of an image queue behind its pull for as long as that runs: one that
// hangs must fail, a slow one must not.
func TestPullEndsWhenItStalls(t *testing.T) {
	defer func(d time.Duration) { pullStallTimeout = d }(pullStallTimeout)
	pullStallTimeout = 400 * time.Millisecond
	for name, tc := range map[string]struct {
		frames int
		ends   bool
	}{"silent": {0, false}, "hangs": {2, false}, "slow": {10, true}} {
		t.Run(name, func(t *testing.T) {
			var pulled atomic.Bool
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !strings.HasSuffix(r.URL.Path, "/images/create") {
					if !pulled.Load() {
						http.Error(w, `{"message":"No such image"}`, http.StatusNotFound)
						return
					}
					fmt.Fprint(w, `{"Id":"sha256:abc"}`)
					return
				}
				for range tc.frames {
					fmt.Fprintln(w, `{"status":"Extracting","id":"l1"}`)
					w.(http.Flusher).Flush()
					time.Sleep(pullStallTimeout / 4)
				}
				if tc.ends {
					pulled.Store(true)
					return
				}
				<-r.Context().Done()
			}))
			defer ts.Close()
			cli, err := client.NewClientWithOpts(client.WithHost(ts.URL), client.WithVersion("1.44"))
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() {
				_, err := NewDockerRuntimeWithClient(cli, "", "").EnsureImage(context.Background(), "img:1")
				done <- err
			}()
			select {
			case err := <-done:
				if tc.ends && err != nil || !tc.ends && !errors.Is(err, errPullStalled) {
					t.Errorf("err = %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("the pull never ended")
			}
		})
	}
}
