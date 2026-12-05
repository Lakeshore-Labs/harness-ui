// Package web is the built UI (vite build: dist/), which the harness-ui command serves.
package web

import (
	"embed"
	"io/fs"
	"net/http"

	"github.com/vearutop/statigz"
)

//go:embed all:dist
var dist embed.FS

// Dist is the built UI: only dist/.gitkeep until the UI is built (make build). Its big files are gzipped
// (vite.config.ts): serve it with Handler.
func Dist() fs.FS {
	f, _ := fs.Sub(dist, "dist")
	return f
}

// Handler serves Dist: a gzipped file as it is to a browser that takes gzip, unpacked for one that doesn't
// (statigz, which serves embedded pre-compressed files as nginx's gzip_static does).
func Handler() http.Handler {
	return statigz.FileServer(dist, statigz.FSPrefix("dist"))
}
