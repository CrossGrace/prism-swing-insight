# Windows 로컬 release 배포 설계

> 상태: 격리된 리허설 및 Draft PR용입니다. 운영 설치, 서비스·작업 스케줄러 등록, 터널, DNS 변경은 수행하지 않았습니다.
> 의존성: PR #61의 `refactor/local-market-intelligence` 브랜치입니다. #61이 병합되기 전에는 이 관리자를 운영 `release`에 연결해도 로컬 서버가 없으므로 사용할 수 없습니다.

## 업데이트 흐름

`node deploy/local-release-manager.mjs`를 직접 실행하면 관리자가 즉시 한 번 확인한 뒤 15분마다 GitHub의 `refs/heads/release`만 조회합니다. GitHub Actions에서 공개 PR 코드를 PC로 실행하는 self-hosted runner는 사용하지 않습니다. PC의 Git은 `git ls-remote`와 해당 release ref fetch로 대상 SHA를 확인합니다. 테스트 ref, PR ref, `main`은 배포 후보가 아닙니다.

각 새 SHA는 격리된 로컬 버전 디렉터리에 가져온 뒤 다음 단계를 통과해야 합니다.

관리자는 체크아웃 HEAD가 확인한 SHA와 같고, 추적·비추적 파일이 수정되지 않았는지 빌드 전후와 서버 재시작 전에 확인합니다. 포트 8283이 이미 사용 중이면 해당 프로세스를 종료하지 않고 새 버전 승격을 거부합니다.

1. 로컬 정적 Swing 파일을 임시 폴더에 복사하고 필수 파일을 확인합니다.
2. 서버와 관리자 JavaScript 문법을 확인하고 합성 저장소를 사용하는 전용 모의 테스트를 실행합니다.
3. 별도 임시 저장공간을 지정해 서버를 `127.0.0.1`에 잠시 실행합니다. 시작 로그로 해당 자식 프로세스가 실제 포트를 열었는지 확인한 다음 `GET /`만 요청합니다. API, 주문, SQLite 쓰기·마이그레이션은 실행하지 않습니다.
4. 확인이 모두 성공한 경우에만 새 프로세스로 전환하고 현재 SHA 파일을 원자적으로 갱신합니다. 이전 프로세스 정지나 새 프로세스 시작이 실패하면 이전 버전을 다시 시작합니다.

이미 활성화한 SHA면 다시 배포하지 않습니다. 활성 SHA의 조상 관계가 아닌 업데이트는 거부합니다. 파일 잠금으로 중복 관리자를 차단합니다. 빌드와 사전 확인 프로세스에는 PATH와 Windows 기본 경로 등 필요한 환경만 전달하며, 사용자 환경의 비밀값은 전달하지 않습니다. 로그에는 상태와 SHA, 고정된 오류 코드만 기록합니다.

릴리스 원본은 `%LOCALAPPDATA%\PRISM\release-deploy` 아래에, SQLite 자료는 별도 `%LOCALAPPDATA%\PRISM\data` 아래에 둡니다. 코드 checkout과 어느 데이터 폴더도 합치지 않습니다. 현재 스크립트는 버전 디렉터리를 자동 정리하지 않으므로 장기간 운영 전 보관 용량과 안전한 이전 버전 정리 정책이 필요합니다.

## Windows에서 상시 실행할 때

이번 PR은 스크립트·테스트·문서만 추가합니다. 관리자 명령을 직접 실행할 때만 서버를 시작하며, Windows 서비스나 작업 스케줄러, 시작 프로그램은 설치하지 않습니다. 운영 시에는 사용자 로그온 시 실행, 중복 실행은 무시, 실패 시 재시작으로 설정한 작업 스케줄러가 사용자 데이터 폴더를 쓰는 관리자에 맞습니다. 새 서비스 설치나 관리자 권한을 요구하지 않습니다. 먼저 Node.js 22 이상 및 Git을 설치된 상태로 확인해야 합니다. WSL은 요구하지 않습니다.

개인 PC가 절전, 꺼짐 또는 오프라인이면 서버와 외부 접속도 사용할 수 없습니다. 작업 스케줄러는 PC가 온라인인 동안만 프로세스를 재시작합니다.

## Cloudflare로 외부 접속을 열기 전

이 저장소에는 호스트명이나 Cloudflare 계정 식별자를 넣지 않았습니다. 사용자가 소유·관리한다고 확인하기 전까지 `analysis.stocksimulation.kr`을 포함한 기존 도메인을 가정하거나 변경하지 않습니다. 고정 HTTPS 주소가 필요하면 Cloudflare에 등록·관리되는 도메인의 Named Tunnel을 검토할 수 있습니다. Tunnel은 바깥으로 연결을 만들기 때문에 PC 방화벽의 인바운드 포트를 열 필요가 없습니다. (`[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)`, `[Tunnel DNS 설정](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/)`)

서버는 `127.0.0.1:8283`에만 바인딩합니다. Tunnel origin에는 서버가 허용하는 Host 헤더를 전달해야 합니다. 외부 브라우저의 HTTPS `Origin`은 loopback 주소와 다르므로, 쓰기 API를 터널 뒤에서 사용할 때는 실행 환경에 `PRISM_LOCAL_PUBLIC_ORIGIN=https://<승인한 호스트명>`을 설정할 수 있습니다. 서버는 해당 HTTPS origin 하나만 정확히 허용하며, 설정이 없으면 기존 loopback origin만 허용합니다. 이 값은 요청 출처 검사일 뿐 사용자 인증을 제공하지 않으므로 Cloudflare Access와 Tunnel origin JWT 검증을 반드시 함께 적용해야 합니다. 현재 실제 origin은 설정하지 않았습니다. 실제 설정의 형태는 다음과 같으며, 값은 사용자가 도메인과 Cloudflare Access 앱을 정한 뒤 채웁니다.

```yaml
ingress:
  - hostname: <사용자가 승인한 서브도메인>
    service: http://127.0.0.1:8283
    originRequest:
      httpHostHeader: 127.0.0.1:8283
      access:
        required: true
        teamName: <Cloudflare Zero Trust 팀 이름>
        audTag:
          - <Access 앱 AUD>
  - service: http_status:404
```

Cloudflare Access 앱은 호스트 전체 경로를 보호해야 합니다. 사용자 본인의 정확한 로그인 계정만 허용하는 Allow 정책을 만들고, 그 외 요청은 기본 거부로 둡니다. 공개 우회 경로, Bypass 정책, 별도 미인증 API/UI 경로를 두지 않습니다. Access가 Cloudflare 앞단에서 모든 UI와 API 요청을 차단하도록 설정하고, Tunnel origin의 Access JWT 확인도 켭니다. (`[Access 정책](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)`, `[앱 경로](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)`, `[origin Access 검증 옵션](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/)`, `[Access JWT 확인](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)`)

Windows에서 cloudflared를 상시 실행하려면 별도 서비스 설치가 가능하지만 관리자 권한이 필요합니다. 이번 작업에서는 설치하지 않았습니다. (`[Windows 서비스 설치](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/as-a-service/windows/)`)

## 이후 운영 연결에 필요한 결정

- Cloudflare에서 실제로 관리하는 도메인과 사용자가 승인한 전용 서브도메인
- Access 허용 대상인 사용자의 정확한 로그인 이메일 및 기존 Zero Trust 팀
- 사용자가 직접 승인하는 Windows 작업 스케줄러 등록 시점과 계정
- 로컬 SQLite 보존·백업 및 버전 디렉터리 정리 정책

이 결정이 확인되어도 DNS, Access, Tunnel, Windows 예약 등록은 별도의 명시적 승인 전에는 바꾸지 않습니다.